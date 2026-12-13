import { useEffect, useRef } from 'react';
import { useUnkeyedReview } from '../../hooks/useUnkeyedReview';

export {
    useUnkeyedReview as useCatalogCreationReview,
    UnkeyedReviewNotice as CatalogCreationReview,
    unkeyedResultUnknown as createResultUnknown,
} from '../../hooks/useUnkeyedReview';

// Both POST and PUT can lose their acknowledgements. Preserve only the kind
// and phase in the existing session registry, even across a page remount.
export function useCatalogWriteReview(entity: '商品' | '供應商', scope: string, unavailable: boolean) {
    const create = useUnkeyedReview(entity, scope, unavailable);
    const edit = useUnkeyedReview(entity, 'edit:' + scope, unavailable);
    return {
        create, edit,
        blocked: create.blocked || edit.blocked,
        uncertain: create.uncertain || edit.uncertain,
        notice: edit.blocked ? {
            ...edit.notice,
            action: `編輯${entity}`,
            pendingLabel: `正在儲存${entity}變更，請勿重複送出。`,
            acknowledgement: '已核對清單，解除編輯限制',
        } : create.notice,
    };
}

export function UnconfirmedCreation() {
    const message = useRef<HTMLParagraphElement>(null);
    useEffect(() => message.current?.focus(), []);
    return <p ref={message} tabIndex={-1} role="alert">結果尚未確認，請勿直接重送。請記下核對資訊後取消表單，回清單重新讀取並核對。</p>;
}
