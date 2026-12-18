import { useEffect, useRef, useState } from 'react';
import { firebaseStorage } from '../utils/firebaseStorage';
import { MAX_RECEIPT_IMAGES, RECEIPT_TOTAL_BUDGET, compressReceiptImage, receiptImagesOf } from '../utils/receiptImages';
import ImageFullView from './ImageFullView';

// 입출금 거래 1건에 직접 붙이는 증빙 사진 (공연 정산 지출의 증빙과는 별개).
// 사진은 거래 문서가 아니라 별도 문서(receipt_tx_<거래id>)에 두고, 거래에는 장수만 적는다.
export const txReceiptKey = (txId) => `tx_${txId}`;

export default function TxReceiptSection({ txId, count, onCountChange }) {
  const inputRef = useRef(null);
  const [images, setImages] = useState([]);
  const [status, setStatus] = useState(count > 0 ? 'loading' : 'ready'); // loading | ready | error
  const [busy, setBusy] = useState(false);
  const [fullImage, setFullImage] = useState(null);
  const key = txReceiptKey(txId);

  useEffect(() => {
    let cancelled = false;
    if (!(count > 0)) return undefined;
    firebaseStorage.loadReceipt(key).then(data => {
      if (cancelled) return;
      if (data === undefined) { setStatus('error'); return; }
      setImages(receiptImagesOf(data));
      setStatus('ready');
    });
    return () => { cancelled = true; };
    // 창을 열 때 한 번만 불러온다 (이후에는 이 화면의 상태가 최신이다)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const onFiles = async (event) => {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    if (files.length === 0 || busy) return;
    setBusy(true);
    try {
      // 저장 전에 서버의 현재 증빙을 다시 읽는다. 읽기에 실패하면 기존 사진을 덮어쓰지 않도록 중단한다.
      const existing = await firebaseStorage.loadReceipt(key);
      if (existing === undefined) { window.alert('기존 증빙을 불러오지 못해 추가하지 않았습니다. 네트워크를 확인하고 다시 시도해 주세요.'); return; }
      const current = receiptImagesOf(existing);
      const available = MAX_RECEIPT_IMAGES - current.length;
      if (available <= 0) { window.alert(`증빙 사진은 최대 ${MAX_RECEIPT_IMAGES}장까지 첨부할 수 있습니다.`); return; }
      const picked = files.slice(0, available);
      if (files.length > available) window.alert(`사진은 최대 ${MAX_RECEIPT_IMAGES}장까지 첨부되어, ${picked.length}장만 추가합니다.`);
      const added = [];
      for (const file of picked) added.push({ image: await compressReceiptImage(file), name: file.name || '' });
      const next = [...current, ...added];
      if (next.reduce((total, item) => total + item.image.length, 0) > RECEIPT_TOTAL_BUDGET) {
        window.alert('선택한 사진의 용량이 너무 큽니다. 사진 수를 줄여 다시 올려 주세요.');
        return;
      }
      const ok = await firebaseStorage.saveReceipt(key, { images: next, txId });
      if (!ok) { window.alert('증빙 저장에 실패했습니다. 네트워크를 확인하고 다시 시도해 주세요.'); return; }
      setImages(next);
      setStatus('ready');
      onCountChange(next.length);
    } catch {
      window.alert('이미지를 읽을 수 없습니다. 사진 파일(JPG/PNG)인지 확인해 주세요.');
    } finally {
      setBusy(false);
    }
  };

  const removeAt = async (index) => {
    if (busy || !window.confirm('이 증빙 사진을 삭제할까요?')) return;
    setBusy(true);
    try {
      const next = images.filter((_, i) => i !== index);
      const ok = next.length > 0 ? await firebaseStorage.saveReceipt(key, { images: next, txId }) : await firebaseStorage.deleteReceipt(key);
      if (!ok) { window.alert('증빙 삭제에 실패했습니다. 네트워크를 확인하고 다시 시도해 주세요.'); return; }
      setImages(next);
      onCountChange(next.length);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
        <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-muted, #64748b)' }}>🧾 증빙 사진{images.length > 0 ? ` (${images.length}장)` : ''}</span>
        <button type="button" disabled={busy || status !== 'ready' || images.length >= MAX_RECEIPT_IMAGES} onClick={() => inputRef.current?.click()}
          style={{ fontSize: 12, fontWeight: 700, borderRadius: 6, padding: '5px 10px', cursor: 'pointer', whiteSpace: 'nowrap', color: '#475569', background: '#f8fafc', border: '1px solid #cbd5e1', opacity: busy || status !== 'ready' || images.length >= MAX_RECEIPT_IMAGES ? 0.5 : 1 }}>
          {busy ? '처리 중…' : '+ 증빙 추가'}
        </button>
      </div>
      <input ref={inputRef} type="file" accept="image/*" multiple onChange={onFiles} style={{ display: 'none' }} />
      {status === 'loading' && <div style={{ fontSize: 12, color: '#94a3b8', marginTop: 6 }}>증빙을 불러오는 중…</div>}
      {status === 'error' && <div style={{ fontSize: 12, color: '#b91c1c', marginTop: 6 }}>증빙을 불러오지 못했습니다. 창을 닫았다가 다시 열어 주세요.</div>}
      {status === 'ready' && images.length === 0 && <div style={{ fontSize: 11, color: 'var(--slate-500, #64748b)', marginTop: 4 }}>이 거래의 영수증·이체 확인증 사진을 붙일 수 있습니다. 추가·삭제는 바로 저장됩니다.</div>}
      {images.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
          {images.map((item, index) => (
            <div key={`${item.name}-${index}`} style={{ position: 'relative', width: 72, height: 72 }}>
              <button type="button" aria-label={`증빙 사진 ${index + 1} 전체 보기`} title="눌러서 전체 보기" onClick={() => setFullImage(item.image)}
                style={{ width: 72, height: 72, padding: 0, borderRadius: 8, overflow: 'hidden', border: '1px solid #cbd5e1', background: '#fff', cursor: 'zoom-in' }}>
                <img src={item.image} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
              </button>
              <button type="button" aria-label={`증빙 사진 ${index + 1} 삭제`} disabled={busy} onClick={() => removeAt(index)}
                style={{ position: 'absolute', top: -6, right: -6, width: 22, height: 22, padding: 0, borderRadius: 11, border: '1px solid #fca5a5', background: '#fff', color: '#dc2626', fontSize: 11, fontWeight: 800, lineHeight: 1, cursor: 'pointer' }}>✕</button>
            </div>
          ))}
        </div>
      )}
      {fullImage && <ImageFullView src={fullImage} onClose={() => setFullImage(null)} />}
    </div>
  );
}
