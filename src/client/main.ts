/**
 * ADR-003 Browser Entrypoint:
 * 唯一の副作用ランナー。純粋関数 `transitionRootHsm` が返した `effects` のみを実行し、
 * 通信結果・SSE イベント・キーボードショートカットを `dispatch` で Root HSM Mediator へ還流する。
 */
import type {
  CommandExecutionOutcome,
  PageRecord,
  ProjectRecord,
  ProjectSnapshot,
  ProjectSseEvent,
} from "../shared/commands";
import {
  createInitialRootHsmState,
  transitionRootHsm,
  type RootEffect,
  type RootHsmEvent,
  type RootHsmState,
} from "./hsm/rootMachine";
import { RootView } from "./views/rootView";

function isTextEntryTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function mountApp(): void {
  const mountEl = document.getElementById("app");
  if (!mountEl) return;

  let state: RootHsmState = createInitialRootHsmState();
  let eventSource: EventSource | null = null;

  const dispatch = (event: RootHsmEvent): void => {
    const result = transitionRootHsm(state, event);
    state = result.nextState;
    if (result.viewPatches.length > 0) {
      rootView.update({ state, patches: result.viewPatches });
    }
    for (const effect of result.effects) {
      void runEffect(effect);
    }
  };

  const rootView = new RootView(dispatch);
  mountEl.appendChild(rootView.el);

  // `guruguru` 準拠のキーボードナビゲーション（IME 変換中・テキスト入力中は奪わない）
  window.addEventListener("keydown", (ev) => {
    if (ev.isComposing) return;

    if (ev.key === "Escape") {
      if (state.layoutPicker) {
        dispatch({ type: "CLOSE_LAYOUT_PICKER" });
        return;
      }
      if (state.pinDraft) {
        dispatch({ type: "CANCEL_PIN_DRAFT" });
        return;
      }
      if (state.pendingDeletePageId) {
        dispatch({ type: "CANCEL_DELETE_PAGE" });
        return;
      }
      if (state.newProjectPopoverOpen) {
        dispatch({ type: "TOGGLE_NEW_PROJECT_POPOVER", open: false });
        return;
      }
      if (state.readerSettingsOpen) {
        dispatch({ type: "TOGGLE_READER_SETTINGS_PANEL" });
        return;
      }
      if (state.workspaceView === "reader") {
        dispatch({ type: "SET_WORKSPACE_VIEW", view: "stage" });
        return;
      }
      dispatch({ type: "POINTER_CANCEL" });
      return;
    }

    if (isTextEntryTarget(ev.target)) return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (state.layoutPicker || state.pinDraft) return;

    if (ev.key === "ArrowRight" || ev.key === "PageDown") {
      ev.preventDefault();
      dispatch({ type: "STEP_PAGE", delta: 1 });
      return;
    }
    if (ev.key === "ArrowLeft" || ev.key === "PageUp") {
      ev.preventDefault();
      dispatch({ type: "STEP_PAGE", delta: -1 });
      return;
    }
    if (
      (ev.key === " " || ev.key === "Spacebar") &&
      state.workspaceView === "reader"
    ) {
      ev.preventDefault();
      dispatch({ type: "STEP_PAGE", delta: 1 });
      return;
    }
    if (ev.key === "Home") {
      ev.preventDefault();
      dispatch({ type: "FIRST_PAGE" });
      return;
    }
    if (ev.key === "End") {
      ev.preventDefault();
      dispatch({ type: "LAST_PAGE" });
      return;
    }
    if (ev.key === "g" || ev.key === "G") {
      ev.preventDefault();
      dispatch({
        type: "SET_WORKSPACE_VIEW",
        view: state.workspaceView === "grid" ? "stage" : "grid",
      });
      return;
    }
    if (ev.key === "r" || ev.key === "R") {
      ev.preventDefault();
      dispatch({
        type: "SET_WORKSPACE_VIEW",
        view: state.workspaceView === "reader" ? "stage" : "reader",
      });
      return;
    }
    if ((ev.key === "c" || ev.key === "C") && state.workspaceView === "stage") {
      ev.preventDefault();
      dispatch({ type: "SELECT_TOOL", tool: "pin" });
    }
  });

  async function runEffect(effect: RootEffect): Promise<void> {
    switch (effect.type) {
      case "FETCH_PROJECTS": {
        try {
          const res = await fetch("/api/projects");
          const data = (await res.json()) as {
            ok: boolean;
            projects?: ProjectRecord[];
          };
          dispatch({
            type: "PROJECTS_LOADED",
            projects: data.projects ?? [],
          });
        } catch (err) {
          dispatch({
            type: "COMMAND_TRANSPORT_FAILED",
            message: `Failed to fetch projects: ${String(err)}`,
          });
        }
        break;
      }

      case "FETCH_PROJECT_SNAPSHOT": {
        try {
          const res = await fetch(
            `/api/projects/${encodeURIComponent(effect.projectId)}`,
          );
          const data = (await res.json()) as {
            ok: boolean;
            snapshot?: ProjectSnapshot;
          };
          if (data.ok && data.snapshot) {
            dispatch({ type: "SNAPSHOT_LOADED", snapshot: data.snapshot });
          }
        } catch (err) {
          dispatch({
            type: "COMMAND_TRANSPORT_FAILED",
            message: `Failed to load project snapshot: ${String(err)}`,
          });
        }
        break;
      }

      case "OPEN_SSE": {
        eventSource?.close();
        const url = `/api/projects/${encodeURIComponent(effect.projectId)}/events`;
        eventSource = new EventSource(url);
        eventSource.addEventListener("connected", () => {
          dispatch({ type: "SSE_CONNECTED" });
        });
        eventSource.addEventListener("command", (msg) => {
          try {
            const parsed = JSON.parse(
              (msg as MessageEvent<string>).data,
            ) as ProjectSseEvent;
            dispatch({ type: "SSE_EVENT_RECEIVED", event: parsed });
          } catch {
            // ignore malformed event payload
          }
        });
        eventSource.onerror = () => {
          dispatch({ type: "SSE_DISCONNECTED" });
        };
        break;
      }

      case "CLOSE_SSE": {
        eventSource?.close();
        eventSource = null;
        dispatch({ type: "SSE_DISCONNECTED" });
        break;
      }

      case "POST_COMMAND": {
        try {
          const res = await fetch("/api/commands", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(effect.envelope),
          });
          const body = (await res.json()) as Record<string, unknown>;
          if (res.ok && body.outcome) {
            dispatch({
              type: "COMMAND_SUCCEEDED",
              outcome: body.outcome as CommandExecutionOutcome,
            });
          } else if (res.status === 409) {
            dispatch({
              type: "COMMAND_CONFLICTED",
              pageId: String(body.pageId ?? ""),
              expectedVersion: Number(body.expectedVersion ?? 0),
              currentVersion: Number(body.currentVersion ?? 0),
              latestPage: (body.latestPage as PageRecord | null) ?? null,
            });
          } else {
            dispatch({
              type: "COMMAND_VALIDATION_FAILED",
              message: String(body.error ?? `HTTP ${res.status}`),
            });
          }
        } catch (err) {
          dispatch({
            type: "COMMAND_TRANSPORT_FAILED",
            message: `Network error: ${String(err)}`,
          });
        }
        break;
      }

      case "POST_RESCUE_INPAINT": {
        try {
          const res = await fetch(
            `/api/projects/${encodeURIComponent(effect.projectId)}/pages/${encodeURIComponent(effect.pageId)}/panels/${encodeURIComponent(effect.panelId)}/rescue-inpaint`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                instruction: effect.instruction,
                maskPngBase64: effect.maskPngBase64,
              }),
            },
          );
          const body = (await res.json()) as Record<string, unknown>;
          if (res.ok) {
            dispatch({
              type: "RESCUE_INPAINT_COMPLETED",
              message: `Rescue inpaint finished (${String(body.status ?? "ok")}).`,
            });
          } else {
            dispatch({
              type: "COMMAND_VALIDATION_FAILED",
              message: String(body.error ?? `HTTP ${res.status}`),
            });
          }
        } catch (err) {
          dispatch({
            type: "COMMAND_TRANSPORT_FAILED",
            message: `Rescue inpaint failed: ${String(err)}`,
          });
        }
        break;
      }

      case "POST_GENERATE_PANEL": {
        try {
          const res = await fetch(
            `/api/projects/${encodeURIComponent(effect.projectId)}/pages/${encodeURIComponent(effect.pageId)}/panels/${encodeURIComponent(effect.panelId)}/generate`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                decisionModel: effect.decisionModel,
                compare: effect.compare ?? false,
              }),
            },
          );
          const body = (await res.json()) as Record<string, unknown>;
          if (res.ok) {
            dispatch({
              type: "RESCUE_INPAINT_COMPLETED",
              message: `Panel generation & audit completed (status=${String(body.finalStatus ?? "ready")}).`,
            });
          } else {
            dispatch({
              type: "COMMAND_VALIDATION_FAILED",
              message: String(body.error ?? `HTTP ${res.status}`),
            });
          }
        } catch (err) {
          dispatch({
            type: "COMMAND_TRANSPORT_FAILED",
            message: `Generate panel failed: ${String(err)}`,
          });
        }
        break;
      }
    }
  }

  dispatch({ type: "BOOT" });
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountApp);
  } else {
    mountApp();
  }
}
