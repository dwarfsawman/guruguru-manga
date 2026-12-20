/**
 * ADR-003: Chain of Responsibility (CoR) イベント中継ユーティリティ。
 *
 * 下位 Passive View で発火した DOM イベントを親階層へバブリングさせ、
 * 中間ノードは階層コンテキスト (`pageId`, `panelId`, `slotId`, `pawnId` 等) を付与して
 * Root HSM Mediator まで中継する役割に徹する。
 */

export type CorHandler<TEvent> = (event: TEvent) => void;

export function createCorRelay<TChildEvent, TParentEvent>(
  parent: CorHandler<TParentEvent>,
  attachContext: (child: TChildEvent) => TParentEvent,
): CorHandler<TChildEvent> {
  return (childEvent: TChildEvent) => {
    parent(attachContext(childEvent));
  };
}
