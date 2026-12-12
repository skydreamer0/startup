import { useEffect, useRef } from 'react';

export {
    useUnkeyedReview as useCatalogCreationReview,
    UnkeyedReviewNotice as CatalogCreationReview,
    unkeyedResultUnknown as createResultUnknown,
} from '../../hooks/useUnkeyedReview';

export function UnconfirmedCreation() {
    const message = useRef<HTMLParagraphElement>(null);
    useEffect(() => message.current?.focus(), []);
    return <p ref={message} tabIndex={-1} role="alert">結果尚未確認，請勿直接重送。請記下核對資訊後取消表單，回清單重新讀取並核對。</p>;
}
