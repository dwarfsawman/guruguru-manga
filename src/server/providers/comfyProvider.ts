/**
 * ADR-005: 12GB VRAM 専有 ComfyUI ダム・ドライバ (`ComfyImageProvider`).
 *
 * - 動的ワークフロー生成（旧 `workflow*.ts`）は行わず、`workflows/` 配下の分岐なし固定 JSON テンプレート
 *   4 本（`flux3_bbox_gen`, `flux3_inpaint`, `sam3_detect`, `birefnet_cutout`）のみを読み込み、
 *   スカラー入力値とアップロード済みファイル名のみを差し替えて実行する。
 */
import { randomUUID } from "node:crypto";
import { basename, join, resolve } from "node:path";
import { computePngMaskStats } from "../pngMaskStats";
import { MINIMAL_VALID_PNG_BYTES } from "./fakeProvider";
import {
  FIXED_COMFY_GRAPHS,
  type BiRefNetCutoutRequest,
  type BiRefNetCutoutResult,
  type FixedComfyGraphId,
  type Flux3BBoxGenRequest,
  type Flux3InpaintRequest,
  type GeneratedImageArtifact,
  type ImageGenerationProvider,
  type ImageProviderCapabilities,
  type Sam3DetectRequest,
  type Sam3DetectResult,
} from "./types";

export interface ComfyModelNames {
  fluxUnet?: string;
  fluxClip?: string;
  fluxVae?: string;
  sam3Checkpoint?: string;
  sam3Unet?: string;
  sam3Clip?: string;
  birefnetModel?: string;
}

export interface ComfyProviderOptions {
  baseUrl?: string;
  workflowsDir?: string;
  pollIntervalMs?: number;
  timeoutMs?: number;
  models?: ComfyModelNames;
  fetchFn?: typeof fetch;
}

type ComfyWorkflowNode = {
  class_type: string;
  inputs: Record<string, unknown>;
};

type ComfyPromptGraph = Record<string, ComfyWorkflowNode>;

interface ComfyHistoryOutputImage {
  filename: string;
  subfolder?: string;
  type?: string;
}

const DEFAULT_WORKFLOWS_DIR = resolve(
  import.meta.dir,
  "..",
  "..",
  "..",
  "workflows",
);
const DUMMY_COMFY_IMAGE_NAME = "guruguru-dummy.png";

export class ComfyImageProvider implements ImageGenerationProvider {
  readonly id = "comfy";
  private readonly baseUrl: string;
  private readonly workflowsDir: string;
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly models: ComfyModelNames;
  private readonly fetchFn: typeof fetch;
  private dummyUploaded = false;

  constructor(options: ComfyProviderOptions = {}) {
    this.baseUrl = (
      options.baseUrl ??
      process.env.COMFYUI_BASE_URL ??
      "http://127.0.0.1:8188"
    ).replace(/\/+$/, "");
    this.workflowsDir = resolve(
      options.workflowsDir ??
        process.env.GURUGURU_WORKFLOWS_DIR ??
        DEFAULT_WORKFLOWS_DIR,
    );
    this.pollIntervalMs = options.pollIntervalMs ?? 150;
    this.timeoutMs =
      options.timeoutMs ?? Number(process.env.COMFYUI_TIMEOUT_MS ?? 300_000);
    this.models = options.models ?? {};
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private async loadFixedTemplate(
    graphId: FixedComfyGraphId,
  ): Promise<ComfyPromptGraph> {
    const templatePath = join(this.workflowsDir, `${graphId}.json`);
    const text = await Bun.file(templatePath).text();
    return JSON.parse(text) as ComfyPromptGraph;
  }

  private async uploadImageBytes(
    bytes: Uint8Array,
    filename: string,
  ): Promise<string> {
    const form = new FormData();
    form.set(
      "image",
      new Blob([Buffer.from(bytes)], { type: "image/png" }),
      filename,
    );
    form.set("type", "input");
    form.set("overwrite", "true");

    const res = await this.fetchFn(`${this.baseUrl}/upload/image`, {
      method: "POST",
      body: form,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`ComfyUI /upload/image failed (${res.status}): ${text}`);
    }
    const parsed = JSON.parse(text) as { name?: string; filename?: string };
    return parsed.name ?? parsed.filename ?? filename;
  }

  private async uploadLocalImage(
    imagePath: string,
    opts: {
      alignMultiple16?: boolean;
      avoidExactSize?: { widthPx: number; heightPx: number };
    } = {},
  ): Promise<string> {
    let bytes: Uint8Array = await Bun.file(imagePath).bytes();
    if (opts.alignMultiple16 || opts.avoidExactSize) {
      try {
        const meta = await new Bun.Image(bytes).metadata();
        const w = meta.width ?? 0;
        const h = meta.height ?? 0;
        if (w > 4 && h > 4) {
          let targetW = w;
          let targetH = h;
          let needsResize = false;

          // Break FLUX 3 1:1 spatial RoPE copy-lock when a reference matches the target canvas size
          if (
            opts.avoidExactSize &&
            Math.abs(w - opts.avoidExactSize.widthPx) <= 16 &&
            Math.abs(h - opts.avoidExactSize.heightPx) <= 16
          ) {
            targetW = Math.max(384, Math.round((w * 0.75) / 16) * 16);
            targetH = Math.max(384, Math.round((h * 0.75) / 16) * 16);
            needsResize = true;
          } else if (opts.alignMultiple16 && (w % 16 !== 0 || h % 16 !== 0)) {
            targetW = Math.max(16, Math.round(w / 16) * 16);
            targetH = Math.max(16, Math.round(h / 16) * 16);
            needsResize = true;
          }

          if (needsResize) {
            bytes = await new Bun.Image(bytes)
              .resize(targetW, targetH, { fit: "fill" })
              .png()
              .bytes();
          }
        }
      } catch {
        // Keep original bytes if image metadata cannot be decoded (e.g. unit test mocks)
      }
    }
    return await this.uploadImageBytes(bytes, basename(imagePath));
  }

  private async ensureDummyImage(): Promise<string> {
    if (!this.dummyUploaded) {
      await this.uploadImageBytes(
        MINIMAL_VALID_PNG_BYTES,
        DUMMY_COMFY_IMAGE_NAME,
      );
      this.dummyUploaded = true;
    }
    return DUMMY_COMFY_IMAGE_NAME;
  }

  private async queueAndAwaitOutputs(
    graph: ComfyPromptGraph,
  ): Promise<Record<string, { images?: ComfyHistoryOutputImage[] }>> {
    const clientId = `guruguru-manga-${randomUUID()}`;
    const queueRes = await this.fetchFn(`${this.baseUrl}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: graph, client_id: clientId }),
    });
    const queueText = await queueRes.text();
    if (!queueRes.ok) {
      throw new Error(
        `ComfyUI /prompt failed (${queueRes.status}): ${queueText}`,
      );
    }
    const queued = JSON.parse(queueText) as { prompt_id?: string };
    if (!queued.prompt_id) {
      throw new Error("ComfyUI /prompt did not return prompt_id");
    }

    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      const histRes = await this.fetchFn(
        `${this.baseUrl}/history/${encodeURIComponent(queued.prompt_id)}`,
      );
      if (histRes.ok) {
        const histJson = (await histRes.json()) as Record<
          string,
          {
            outputs?: Record<string, { images?: ComfyHistoryOutputImage[] }>;
            status?: { status_str?: string; messages?: unknown[] };
          }
        >;
        const entry = histJson[queued.prompt_id];
        if (entry?.status?.status_str === "error") {
          throw new Error(
            `ComfyUI prompt ${queued.prompt_id} failed: ${JSON.stringify(entry.status)}`,
          );
        }
        if (entry?.outputs && Object.keys(entry.outputs).length > 0) {
          return entry.outputs;
        }
      }
      await Bun.sleep(this.pollIntervalMs);
    }

    throw new Error(`Timed out waiting for ComfyUI prompt ${queued.prompt_id}`);
  }

  private async fetchOutputImage(
    info: ComfyHistoryOutputImage,
  ): Promise<Uint8Array> {
    const params = new URLSearchParams({
      filename: info.filename,
      type: info.type ?? "output",
    });
    if (info.subfolder) params.set("subfolder", info.subfolder);
    const res = await this.fetchFn(`${this.baseUrl}/view?${params.toString()}`);
    if (!res.ok) {
      throw new Error(
        `ComfyUI /view failed (${res.status}) for ${info.filename}`,
      );
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  async getCapabilities(): Promise<ImageProviderCapabilities> {
    return {
      providerId: this.id,
      displayName:
        "ComfyUI Fixed 4-Graph Driver (FLUX 3 Klein INT8 + SAM3 + BiRefNet)",
      supportedGraphs: FIXED_COMFY_GRAPHS,
      maxReferenceImages: 10,
      checkedAt: new Date().toISOString(),
    };
  }

  async generatePanelBBox(
    req: Flux3BBoxGenRequest,
  ): Promise<GeneratedImageArtifact> {
    const graph = await this.loadFixedTemplate("flux3_bbox_gen");
    const dummyName = await this.ensureDummyImage();

    if (this.models.fluxUnet && graph["1"]) {
      graph["1"].inputs.unet_name = this.models.fluxUnet;
    }
    if (this.models.fluxClip && graph["2"]) {
      graph["2"].inputs.clip_name = this.models.fluxClip;
    }
    if (this.models.fluxVae && graph["3"]) {
      graph["3"].inputs.vae_name = this.models.fluxVae;
    }

    if (graph["4"]) {
      graph["4"].inputs.width = req.canvas.widthPx;
      graph["4"].inputs.height = req.canvas.heightPx;
    }

    const refs = req.references.slice(0, 10);
    const refClauses: string[] = [];
    for (let i = 0; i < refs.length; i += 1) {
      const ref = refs[i]!;
      const tag = `<ref_image_${i}>`;
      if (ref.category === "cast") {
        refClauses.push(
          `take character ${ref.castId ?? "subject"}'s face, hair, and outfit identity from ${tag} in a newly drawn pose`,
        );
      } else if (ref.category === "background") {
        refClauses.push(
          `set the scene in the environment world of ${tag} from the requested camera angle`,
        );
      } else if (ref.category === "prop") {
        refClauses.push(`use ${tag} for prop design when shown`);
      } else if (ref.category === "style") {
        refClauses.push(
          `use crisp black ink linework and manga shading inspired by ${tag} without copying its subject`,
        );
      }
    }

    const layoutRows: Array<{
      id: string;
      bbox: [number, number, number, number];
      desc: string;
    }> = [];
    const pawnRefs: string[] = [];
    req.pawns.forEach((p, idx) => {
      const objId = `obj_${idx + 1}`;
      const [x1, y1, x2, y2] = p.normalizedBBox;
      const toGrid = (v: number) =>
        Math.max(0, Math.min(1000, Math.round(v * 1000)));
      const ymin = toGrid(Math.min(y1, y2));
      const xmin = toGrid(Math.min(x1, x2));
      const ymax = toGrid(Math.max(y1, y2));
      const xmax = toGrid(Math.max(x1, x2));
      const refIdx = refs.findIndex(
        (r) => r.category === "cast" && r.castId === p.castId,
      );
      const refNote = refIdx >= 0 ? ` matching <ref_image_${refIdx}>` : "";
      layoutRows.push({
        id: objId,
        bbox: [ymin, xmin, ymax, xmax],
        desc: `${p.castId}${refNote}, facing ${p.facing}`,
      });
      pawnRefs.push(`${p.castId} <${objId}>`);
    });

    const promptSegments =
      refs.length > 0
        ? [
            `Create a newly composed frame (do not copy reference composition): ${req.prompt}`,
          ]
        : [req.prompt];
    if (refClauses.length > 0) {
      promptSegments.push(`References: ${refClauses.join("; ")}.`);
    }
    if (pawnRefs.length > 0) {
      promptSegments.push(
        `Place ${pawnRefs.join(", ")} in their layout boxes.`,
      );
    }
    const basePrompt = promptSegments.join(" ");
    const fullPrompt =
      layoutRows.length > 0
        ? `${basePrompt} ${JSON.stringify(layoutRows)}`
        : basePrompt;

    const assignPromptText = (
      node: ComfyWorkflowNode | undefined,
      text: string,
    ) => {
      if (!node) return;
      if ("text" in node.inputs || node.class_type === "CLIPTextEncode") {
        node.inputs.text = text;
      } else {
        node.inputs.clip_l = text;
        node.inputs.t5xxl = text;
      }
    };

    assignPromptText(graph["5"], fullPrompt);
    assignPromptText(graph["6"], req.negativePrompt ?? "");

    // Bind up to 10 fixed reference slots without altering node set
    for (let i = 0; i < 10; i += 1) {
      const loadNodeId = String(101 + i);
      const encodeNodeId = String(201 + i);
      const refLatentNodeId = String(301 + i);
      const ref = refs[i];
      if (ref) {
        const uploaded = await this.uploadLocalImage(ref.imagePath, {
          alignMultiple16: true,
          avoidExactSize: req.canvas,
        });
        graph[loadNodeId]!.inputs.image = uploaded;
        graph[refLatentNodeId]!.inputs.latent = [encodeNodeId, 0];
      } else {
        graph[loadNodeId]!.inputs.image = dummyName;
        delete graph[refLatentNodeId]!.inputs.latent;
      }
    }

    if (graph["400"]) {
      graph["400"].inputs.seed = req.seed;
      graph["400"].inputs.steps = req.steps ?? 16;
    }
    if (graph["402"]) {
      graph["402"].inputs.filename_prefix = `${req.slotId}_txt2img`;
    }

    const outputs = await this.queueAndAwaitOutputs(graph);
    const saved = outputs["402"]?.images?.[0];
    if (!saved) {
      throw new Error(
        "flux3_bbox_gen produced no SaveImage output on node 402",
      );
    }
    const pngBytes = await this.fetchOutputImage(saved);
    return {
      pngBytes,
      filename: saved.filename,
      seed: req.seed,
      graphId: "flux3_bbox_gen",
    };
  }

  async inpaintRegion(
    req: Flux3InpaintRequest,
  ): Promise<GeneratedImageArtifact> {
    const graph = await this.loadFixedTemplate("flux3_inpaint");
    const uploadedSrc = await this.uploadLocalImage(req.sourceImagePath, {
      alignMultiple16: true,
    });
    const uploadedMask = await this.uploadLocalImage(req.maskImagePath, {
      alignMultiple16: true,
    });

    if (this.models.fluxUnet && graph["1"]) {
      graph["1"].inputs.unet_name = this.models.fluxUnet;
    }
    if (this.models.fluxClip && graph["2"]) {
      graph["2"].inputs.clip_name = this.models.fluxClip;
    }
    if (this.models.fluxVae && graph["3"]) {
      graph["3"].inputs.vae_name = this.models.fluxVae;
    }
    if (graph["4"]) graph["4"].inputs.image = uploadedSrc;
    if (graph["5"]) graph["5"].inputs.image = uploadedMask;
    if (graph["6"]) {
      const inpaintPrompt = `In <ref_image_0>, ${req.prompt}`;
      if (
        "text" in graph["6"].inputs ||
        graph["6"].class_type === "CLIPTextEncode"
      ) {
        graph["6"].inputs.text = inpaintPrompt;
      } else {
        graph["6"].inputs.clip_l = inpaintPrompt;
        graph["6"].inputs.t5xxl = inpaintPrompt;
      }
    }
    if (graph["9"]) {
      graph["9"].inputs.seed = req.seed;
      graph["9"].inputs.steps = req.steps ?? 16;
      graph["9"].inputs.denoise = req.denoise ?? 0.75;
    }
    if (graph["11"]) {
      graph["11"].inputs.filename_prefix = `${req.slotId}_inpaint`;
    }

    const outputs = await this.queueAndAwaitOutputs(graph);
    const saved = outputs["11"]?.images?.[0];
    if (!saved) {
      throw new Error("flux3_inpaint produced no SaveImage output on node 11");
    }
    const pngBytes = await this.fetchOutputImage(saved);
    return {
      pngBytes,
      filename: saved.filename,
      seed: req.seed,
      graphId: "flux3_inpaint",
    };
  }

  async detectSam3(req: Sam3DetectRequest): Promise<Sam3DetectResult> {
    const graph = await this.loadFixedTemplate("sam3_detect");
    const uploadedSrc = await this.uploadLocalImage(req.sourceImagePath);

    if (graph["1"]) {
      if (graph["1"].class_type === "CheckpointLoaderSimple") {
        if (this.models.sam3Checkpoint) {
          graph["1"].inputs.ckpt_name = this.models.sam3Checkpoint;
        }
      } else if (this.models.sam3Unet) {
        graph["1"].inputs.unet_name = this.models.sam3Unet;
      }
    }
    if (this.models.sam3Clip && graph["2"]) {
      graph["2"].inputs.clip_name = this.models.sam3Clip;
    }
    if (graph["3"]) graph["3"].inputs.image = uploadedSrc;
    if (graph["4"]) graph["4"].inputs.text = req.targetNoun;

    // Read source image dimensions via Bun.Image metadata so CreateBoundingBoxes aligns in pixels
    const meta = await new Bun.Image(req.sourceImagePath).metadata();
    const imgW = meta.width || 1024;
    const imgH = meta.height || 1024;
    if (graph["5"]) {
      graph["5"].inputs.width = imgW;
      graph["5"].inputs.height = imgH;
      if (req.restrictPixelBBox) {
        const [x1, y1, x2, y2] = req.restrictPixelBBox;
        graph["5"].inputs.bboxes = JSON.stringify([
          {
            x: x1,
            y: y1,
            width: Math.max(1, x2 - x1),
            height: Math.max(1, y2 - y1),
          },
        ]);
      } else {
        graph["5"].inputs.bboxes = JSON.stringify([
          { x: 0, y: 0, width: imgW, height: imgH },
        ]);
      }
    }

    const outputs = await this.queueAndAwaitOutputs(graph);
    const saved = outputs["8"]?.images?.[0];
    if (!saved) {
      throw new Error("sam3_detect produced no mask output on node 8");
    }
    const maskPngBytes = await this.fetchOutputImage(saved);
    const stats = computePngMaskStats(maskPngBytes);
    return {
      maskPngBytes,
      detectedNormalizedBBox: stats.detectedNormalizedBBox,
      maskAreaRatio: stats.maskAreaRatio,
    };
  }

  async cutoutBiRefNet(
    req: BiRefNetCutoutRequest,
  ): Promise<BiRefNetCutoutResult> {
    const graph = await this.loadFixedTemplate("birefnet_cutout");
    const uploadedSrc = await this.uploadLocalImage(req.sourceImagePath);
    if (this.models.birefnetModel && graph["1"]) {
      graph["1"].inputs.bg_removal_name = this.models.birefnetModel;
    }
    if (graph["2"]) graph["2"].inputs.image = uploadedSrc;

    const outputs = await this.queueAndAwaitOutputs(graph);
    const fgInfo = outputs["6"]?.images?.[0];
    const maskInfo = outputs["7"]?.images?.[0];
    if (!fgInfo || !maskInfo) {
      throw new Error(
        "birefnet_cutout produced incomplete outputs on nodes 6/7",
      );
    }
    const [foregroundRgbaPngBytes, alphaMaskPngBytes] = await Promise.all([
      this.fetchOutputImage(fgInfo),
      this.fetchOutputImage(maskInfo),
    ]);
    return { foregroundRgbaPngBytes, alphaMaskPngBytes };
  }

  async interruptAll(): Promise<void> {
    await this.fetchFn(`${this.baseUrl}/interrupt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
  }
}
