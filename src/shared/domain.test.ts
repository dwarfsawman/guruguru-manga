import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  BODY_FACING_8,
  FLUX3_KLEIN_MAX_REFERENCES,
  PRINCIPAL_REQUIRED_REFERENCE_ROLES,
  applyNonDegradationRule,
  compileStorySectionReferences,
  facingToTurnaroundRole,
  selectBestRevisionOnBudgetExhausted,
  validateCastTierGate,
  type ActiveReferenceAsset,
  type BodyFacing8,
  type CastDefinition,
  type PanelBackgroundMode,
  type ReferenceRole,
  type Revision,
  type StorySectionMemory,
} from "./domain";

function makeRefAsset(
  id: string,
  role: ReferenceRole,
  castId: string | null = null,
  variantId = "base",
): ActiveReferenceAsset {
  return {
    slot: {
      id,
      projectId: "proj_1",
      kind: "reference",
      role,
      castId,
      variantId,
      tag: null,
      status: "approved",
    },
    activeRevision: {
      id: `rev_${id}`,
      slotId: id,
      parentId: null,
      kind: "txt2img",
      imagePath: `/data/refs/${id}.png`,
      maskPath: null,
      auditScore: 0.95,
      isActive: true,
      createdAt: "2026-12-19T00:00:00.000Z",
    },
  };
}

describe("ADR-001 / ADR-006 / ADR-007 domain logic", () => {
  test("validateCastTierGate enforces principal 6-sheet gate, supporting 1-sheet gate, and mob prompt gate", () => {
    const alice: CastDefinition = {
      id: "alice",
      name: "アリス",
      tier: "principal",
      appearancePrompt: "silver short hair, white pilot suit",
    };
    const operator: CastDefinition = {
      id: "op",
      name: "オペレーター",
      tier: "supporting",
      appearancePrompt: "glasses, navy uniform",
    };
    const passerby: CastDefinition = {
      id: "mob_1",
      name: "通行人",
      tier: "mob",
      appearancePrompt: "hooded jacket",
    };

    const incomplete = validateCastTierGate(
      [{ cast: alice }, { cast: operator }, { cast: passerby }],
      [makeRefAsset("alice_face", "front_face", "alice")],
    );
    expect(incomplete.ok).toBe(false);
    expect(incomplete.issues).toHaveLength(2);

    const fullRefs: ActiveReferenceAsset[] = [
      ...PRINCIPAL_REQUIRED_REFERENCE_ROLES.map((role) =>
        makeRefAsset(`alice_${role}`, role, "alice", "base"),
      ),
      makeRefAsset("op_body", "full_body", "op", "base"),
    ];
    const complete = validateCastTierGate(
      [{ cast: alice }, { cast: operator }, { cast: passerby }],
      fullRefs,
    );
    expect(complete.ok).toBe(true);
    expect(complete.issues).toHaveLength(0);
  });

  test("compileStorySectionReferences selects facing-matched turnaround and drops background on effect/blank", () => {
    const alice: CastDefinition = {
      id: "alice",
      name: "アリス",
      tier: "principal",
      appearancePrompt: "silver short hair",
    };
    const castById = new Map<string, CastDefinition>([["alice", alice]]);
    const refs: ActiveReferenceAsset[] = [
      ...PRINCIPAL_REQUIRED_REFERENCE_ROLES.map((role) =>
        makeRefAsset(`alice_${role}`, role, "alice", "pilot"),
      ),
      makeRefAsset("bg_est", "background_anchor"),
      makeRefAsset("bg_rev", "background_anchor"),
      makeRefAsset("prop_rifle", "prop"),
      makeRefAsset("style_main", "style"),
    ];

    const section: StorySectionMemory = {
      id: "sec_1",
      projectId: "proj_1",
      title: "コックピット",
      locationTag: "cockpit",
      timeOfDayTag: "night",
      castVariants: { alice: "pilot" },
      backgroundAnchors: { establishing: "bg_est", reverse: "bg_rev" },
      propSlotIds: ["prop_rifle"],
      styleSlotId: "style_main",
    };

    const backShot = compileStorySectionReferences({
      section,
      pawns: [{ castId: "alice", facing: "N" }],
      castById,
      backgroundMode: "scene",
      viewTag: "reverse",
      availableReferences: refs,
    });
    expect(backShot.map((r) => r.slotId)).toEqual([
      "alice_turnaround_back",
      "bg_rev",
      "prop_rifle",
      "style_main",
    ]);

    const effectShot = compileStorySectionReferences({
      section,
      pawns: [{ castId: "alice", facing: "E" }],
      castById,
      backgroundMode: "effect",
      viewTag: "reverse",
      availableReferences: refs,
    });
    expect(effectShot.map((r) => r.slotId)).toEqual([
      "alice_turnaround_side",
      "prop_rifle",
      "style_main",
    ]);
  });

  test("applyNonDegradationRule rolls back inpaint when score degrades below parent", () => {
    const parent: Revision = {
      id: "rev_1",
      slotId: "slot_1",
      parentId: null,
      kind: "txt2img",
      imagePath: "/img/1.png",
      maskPath: null,
      auditScore: 0.78,
      isActive: true,
      createdAt: "2026-12-19T00:00:00.000Z",
    };
    const degradedChild: Revision = {
      id: "rev_2",
      slotId: "slot_1",
      parentId: "rev_1",
      kind: "inpaint",
      imagePath: "/img/2.png",
      maskPath: "/mask/2.png",
      auditScore: 0.65,
      isActive: false,
      createdAt: "2026-12-19T00:00:01.000Z",
    };
    const res = applyNonDegradationRule([parent, degradedChild], "rev_2");
    expect(res.rolledBack).toBe(true);
    expect(res.activeRevisionId).toBe("rev_1");
    expect(res.revisions.find((r) => r.isActive)?.id).toBe("rev_1");

    const improvedChild: Revision = {
      ...degradedChild,
      id: "rev_3",
      auditScore: 0.89,
    };
    const res2 = applyNonDegradationRule(
      [...res.revisions, improvedChild],
      "rev_3",
    );
    expect(res2.rolledBack).toBe(false);
    expect(res2.activeRevisionId).toBe("rev_3");
    expect(selectBestRevisionOnBudgetExhausted(res2.revisions)?.id).toBe(
      "rev_3",
    );
  });
});

describe("Domain property-based tests (fast-check)", () => {
  test("compileStorySectionReferences never exceeds 10 references and preserves priority order", () => {
    const casts: CastDefinition[] = Array.from({ length: 8 }, (_, i) => ({
      id: `cast_${i}`,
      name: `Cast ${i}`,
      tier: i % 3 === 0 ? "principal" : i % 3 === 1 ? "supporting" : "mob",
      appearancePrompt: "appearance",
    }));
    const castById = new Map(casts.map((c) => [c.id, c]));
    const refs: ActiveReferenceAsset[] = [
      ...casts.flatMap((c) =>
        PRINCIPAL_REQUIRED_REFERENCE_ROLES.map((role) =>
          makeRefAsset(`${c.id}_${role}`, role, c.id, "base"),
        ),
      ),
      makeRefAsset("bg_1", "background_anchor"),
      makeRefAsset("prop_1", "prop"),
      makeRefAsset("prop_2", "prop"),
      makeRefAsset("prop_3", "prop"),
      makeRefAsset("style_1", "style"),
    ];
    const section: StorySectionMemory = {
      id: "sec",
      projectId: "proj",
      title: "test",
      locationTag: "loc",
      timeOfDayTag: "day",
      castVariants: {},
      backgroundAnchors: { establishing: "bg_1" },
      propSlotIds: ["prop_1", "prop_2", "prop_3"],
      styleSlotId: "style_1",
    };

    const pawnArb = fc.record({
      castId: fc.constantFrom(...casts.map((c) => c.id)),
      facing: fc.constantFrom<BodyFacing8>(...BODY_FACING_8),
    });

    fc.assert(
      fc.property(
        fc.array(pawnArb, { minLength: 0, maxLength: 10 }),
        fc.constantFrom<PanelBackgroundMode>("scene", "effect", "blank"),
        (pawns, bgMode) => {
          const compiled = compileStorySectionReferences({
            section,
            pawns,
            castById,
            backgroundMode: bgMode,
            availableReferences: refs,
          });
          expect(compiled.length).toBeLessThanOrEqual(
            FLUX3_KLEIN_MAX_REFERENCES,
          );
          if (bgMode !== "scene") {
            expect(compiled.some((e) => e.category === "background")).toBe(
              false,
            );
          }
          expect(
            compiled.filter((e) => e.category === "cast").length,
          ).toBeLessThanOrEqual(4);
          expect(
            compiled.filter((e) => e.category === "prop").length,
          ).toBeLessThanOrEqual(2);
          // Verify deterministic category ordering: cast -> background -> prop -> style
          const orderRank = {
            cast: 0,
            background: 1,
            prop: 2,
            style: 3,
          } as const;
          for (let i = 1; i < compiled.length; i += 1) {
            expect(orderRank[compiled[i]!.category]).toBeGreaterThanOrEqual(
              orderRank[compiled[i - 1]!.category],
            );
          }
          for (const f of BODY_FACING_8) {
            expect([
              "turnaround_front",
              "turnaround_side",
              "turnaround_back",
            ]).toContain(facingToTurnaroundRole(f));
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  test("stateful Revision command sequences maintain single active revision and non-degradation on inpaint", () => {
    interface ModelState {
      revisions: Revision[];
      nextId: number;
    }

    class RerollTxt2ImgCommand implements fc.Command<ModelState, ModelState> {
      constructor(readonly score: number) {}
      check(): boolean {
        return true;
      }
      run(m: ModelState, r: ModelState): void {
        const id = `rev_${r.nextId}`;
        r.nextId += 1;
        m.nextId = r.nextId;
        const nextRev: Revision = {
          id,
          slotId: "slot_1",
          parentId: null,
          kind: "txt2img",
          imagePath: `/img/${id}.png`,
          maskPath: null,
          auditScore: this.score,
          isActive: false,
          createdAt: "2026-12-19T00:00:00.000Z",
        };
        const res = applyNonDegradationRule([...r.revisions, nextRev], id);
        r.revisions = res.revisions;
        m.revisions = res.revisions;
        expect(r.revisions.filter((rev) => rev.isActive)).toHaveLength(1);
      }
      toString(): string {
        return `Reroll(${this.score.toFixed(3)})`;
      }
    }

    class InpaintActiveCommand implements fc.Command<ModelState, ModelState> {
      constructor(readonly score: number) {}
      check(m: Readonly<ModelState>): boolean {
        return m.revisions.some((rev) => rev.isActive);
      }
      run(m: ModelState, r: ModelState): void {
        const parent = r.revisions.find((rev) => rev.isActive)!;
        const parentScore = parent.auditScore ?? 0;
        const id = `rev_${r.nextId}`;
        r.nextId += 1;
        m.nextId = r.nextId;
        const child: Revision = {
          id,
          slotId: "slot_1",
          parentId: parent.id,
          kind: "inpaint",
          imagePath: `/img/${id}.png`,
          maskPath: `/mask/${id}.png`,
          auditScore: this.score,
          isActive: false,
          createdAt: "2026-12-19T00:00:00.000Z",
        };
        const res = applyNonDegradationRule([...r.revisions, child], id);
        r.revisions = res.revisions;
        m.revisions = res.revisions;

        const activeList = r.revisions.filter((rev) => rev.isActive);
        expect(activeList).toHaveLength(1);
        expect(activeList[0]!.auditScore ?? 0).toBeGreaterThanOrEqual(
          parentScore,
        );
      }
      toString(): string {
        return `Inpaint(${this.score.toFixed(3)})`;
      }
    }

    const commandsArb = fc.commands(
      [
        fc
          .double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true })
          .map((s) => new RerollTxt2ImgCommand(s)),
        fc
          .double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true })
          .map((s) => new InpaintActiveCommand(s)),
      ],
      { maxCommands: 25 },
    );

    fc.assert(
      fc.property(commandsArb, (cmds) => {
        const setup = () => ({
          model: { revisions: [] as Revision[], nextId: 1 },
          real: { revisions: [] as Revision[], nextId: 1 },
        });
        fc.modelRun(setup, cmds);
      }),
      { numRuns: 100 },
    );
  });
});
