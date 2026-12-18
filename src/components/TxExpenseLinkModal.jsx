import { useMemo, useState } from 'react';
import { firebaseStorage } from '../utils/firebaseStorage';
import { netAmountOf } from '../utils/calculations';
import ImageFullView from './ImageFullView';

// 입출금 거래 1건과 공연 정산 지출(여러 건 가능)의 연결 창.
// 연결된 지출이 있으면 먼저 그 내역(+증빙)만 보여 주고, "편집"을 눌러야 체크 화면으로 바뀐다.
// 공연 정산 화면의 "거래 연결"과 같은 데이터(지출의 tx 필드)를 쓴다.
const won = (n) => `${Math.round(Number(n) || 0).toLocaleString()}원`;
const categoryOf = (e) => (String(e?.category ?? '').trim() || String(e?.label || '').split('_')[0].trim() || '기타');
const memoOf = (e) => (e?.memo !== undefined ? String(e.memo) : String(e?.label || '').split('_').slice(1).join('_'));
const keyOf = (show, e) => `${show.id}::${e.id}`;
// 증빙 문서: 새 형식({ images: [] })과 예전 형식({ image, name }) 모두 읽는다.
const receiptImagesOf = (data) => {
  if (Array.isArray(data?.images)) return data.images.filter(item => item && typeof item.image === 'string' && item.image).map(item => ({ image: item.image, name: String(item.name || '') }));
  return data?.image ? [{ image: data.image, name: String(data.name || '') }] : [];
};

export default function TxExpenseLinkModal({ tx, shows, transactions = [], onClose, onSaved }) {
  // 출금 뒤 일부를 다시 입금한 경우(상계 거래 연결)에는 그만큼 뺀 실제 금액으로 지출 합계와 비교한다.
  const { gross, offset, net: txAmount } = netAmountOf(tx, transactions);
  const txTime = Date.parse(String(tx.datetime || '').slice(0, 10)) || 0;

  const rows = useMemo(() => {
    const list = [];
    (shows || []).forEach(show => {
      const expenses = show?.settlement?.expenses;
      if (!Array.isArray(expenses)) return;
      expenses.forEach(e => {
        const amount = Number(e.amount) || 0;
        const time = Date.parse(e.date || '') || 0;
        list.push({
          key: keyOf(show, e), show, e, amount,
          linkedHere: e?.tx?.id === tx.id,
          linkedElsewhere: Boolean(e?.tx?.id) && e.tx.id !== tx.id,
          exact: amount === txAmount,
          dayGap: txTime && time ? Math.abs(time - txTime) / 86400000 : 9999,
        });
      });
    });
    // 이미 이 거래에 연결된 지출 → 금액이 같은 지출 → 날짜가 가까운 순서
    return list.sort((a, b) => (Number(b.linkedHere) - Number(a.linkedHere)) || (Number(b.exact) - Number(a.exact)) || (a.dayGap - b.dayGap));
  }, [shows, tx.id, txAmount, txTime]);

  const linkedRows = useMemo(() => rows.filter(r => r.linkedHere).sort((a, b) => String(a.e.date || '').localeCompare(String(b.e.date || ''))), [rows]);
  const [editing, setEditing] = useState(linkedRows.length === 0); // 연결된 내역이 있으면 보기 화면부터
  const [selected, setSelected] = useState(() => new Set(linkedRows.map(r => r.key)));
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState(null); // 증빙 보기 { title, loading, images, index }
  const [fullImage, setFullImage] = useState(null); // 전체 보기로 띄운 사진

  const q = query.replace(/\s+/g, '').toLowerCase();
  const digits = q.replace(/[^0-9]/g, '');
  const visible = rows.filter(r => {
    if (!q) return true;
    const text = `${r.show.title || ''}${categoryOf(r.e)}${memoOf(r.e)}${r.e.paidBy || ''}${r.e.date || ''}`.replace(/\s+/g, '').toLowerCase();
    return text.includes(q) || (digits && String(Math.round(r.amount)).includes(digits));
  }).slice(0, 80);

  const selectedRows = rows.filter(r => selected.has(r.key));
  const selectedTotal = selectedRows.reduce((sum, r) => sum + r.amount, 0);
  const linkedTotal = linkedRows.reduce((sum, r) => sum + r.amount, 0);
  const initialKeys = linkedRows.map(r => r.key).sort().join('|');
  const dirty = [...selected].sort().join('|') !== initialKeys;

  const toggle = (row) => {
    if (row.linkedElsewhere || saving) return;
    setSelected(prev => { const next = new Set(prev); if (next.has(row.key)) next.delete(row.key); else next.add(row.key); return next; });
  };

  const submit = async () => {
    if (saving || !dirty) return;
    setSaving(true);
    setError('');
    const saved = await firebaseStorage.setTransactionExpenseLinks(tx, selected, txAmount);
    setSaving(false);
    if (!Array.isArray(saved)) { setError('저장에 실패했습니다. 네트워크를 확인하고 다시 시도해 주세요.'); return; }
    onSaved(saved);
  };

  const openReceipt = async (row) => {
    const title = `${categoryOf(row.e)}${memoOf(row.e) ? ` · ${memoOf(row.e)}` : ''}`;
    setReceipt({ title, loading: true, images: [], index: 0 });
    const data = await firebaseStorage.loadReceipt(String(row.e.receiptRef || row.e.id));
    setReceipt(prev => (prev && prev.title === title ? { ...prev, loading: false, images: receiptImagesOf(data) } : prev));
  };

  const compareLine = (count, total) => (
    <div style={{ fontSize: 12, color: '#475569', fontVariantNumeric: 'tabular-nums' }}>
      {editing ? '선택' : '연결'} {count}건 · 합계 <b>{won(total)}</b> / {offset > 0 ? '실제 금액' : '거래 금액'} {won(txAmount)}
      {count > 0 && (total === txAmount
        ? <span style={{ color: '#047857', fontWeight: 800 }}> · 일치</span>
        : <span style={{ color: '#b45309', fontWeight: 800 }}> · 차이 {won(Math.abs(txAmount - total))}</span>)}
    </div>
  );

  const rowText = (row) => {
    const memo = memoOf(row.e);
    return (
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ display: 'block', fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{categoryOf(row.e)}{memo ? ` · ${memo}` : ''}</span>
        <span style={{ display: 'block', marginTop: 2, fontSize: 11, color: '#64748b', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {row.show.title || '(공연명 없음)'}{row.e.date ? ` · ${row.e.date}` : ''}{String(row.e.paidBy || '').trim() ? ` · 선결제 ${String(row.e.paidBy).trim()}` : ''}
          {editing && row.linkedElsewhere && <span style={{ color: '#b45309', fontWeight: 700 }}> · 다른 거래에 연결됨</span>}
        </span>
      </span>
    );
  };
  const amountCell = (row) => <span style={{ fontWeight: 800, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{won(row.amount)}</span>;

  return (
    <div className="modal-overlay" onClick={() => { if (!saving) onClose(); }}>
      <div className="modal-sheet" style={{ maxWidth: 560, display: 'flex', flexDirection: 'column', gap: 10, maxHeight: '88vh' }} onClick={e => e.stopPropagation()}>
        <div className="modal-handle" />
        <div>
          <h3 style={{ fontSize: 18, fontWeight: 800, margin: 0 }}>{editing ? '공연 지출 연결 편집' : '연결된 공연 지출'}</h3>
          <div style={{ marginTop: 4, fontSize: 13, color: '#475569', overflowWrap: 'anywhere' }}>
            {String(tx.datetime || '').slice(0, 16)} · <b>{tx.description || '(내용 없음)'}</b> · <b>{won(gross)}</b>
          </div>
          {offset > 0 ? (
            <div style={{ marginTop: 4, fontSize: 12, color: '#1d4ed8', fontWeight: 700 }}>상계된 입금 {won(offset)}을 빼고 실제 {won(txAmount)}으로 비교합니다.</div>
          ) : editing ? (
            <div style={{ marginTop: 4, fontSize: 11, color: '#94a3b8' }}>넉넉히 출금한 뒤 일부를 다시 입금했다면, 거래 수정 창의 '상계 거래 연결'에서 그 입금을 이 출금과 묶어 주세요. 그 금액을 뺀 실제 금액으로 비교합니다.</div>
          ) : null}
        </div>

        {!editing ? (
          <>
            <div style={{ overflowY: 'auto', display: 'grid', minHeight: 60 }}>
              {linkedRows.map(row => (
                <div key={row.key} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 4px', borderTop: '1px dashed #f1f5f9', fontSize: 12, color: '#1e293b' }}>
                  {rowText(row)}
                  {row.e.receipt
                    ? <button type="button" onClick={() => openReceipt(row)} style={{ padding: '3px 8px', borderRadius: 8, border: '1px solid #bfdbfe', background: '#eff6ff', color: '#1d4ed8', fontSize: 11, fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap' }}>증빙 보기</button>
                    : <span style={{ fontSize: 11, color: '#cbd5e1', whiteSpace: 'nowrap' }}>증빙 없음</span>}
                  {amountCell(row)}
                </div>
              ))}
            </div>
            <div style={{ borderTop: '1px solid #e2e8f0', paddingTop: 10, display: 'grid', gap: 8 }}>
              {compareLine(linkedRows.length, linkedTotal)}
              <div style={{ display: 'flex', flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                {[...new Map(linkedRows.map(row => [row.show.id, row.show])).values()].map(show => (
                  <button key={show.id} type="button" title="새 탭에서 이 공연의 티켓 관리(공연 정산)를 엽니다" onClick={() => window.open(`/manage/${show.id}?title=${encodeURIComponent(show.title || '')}`, '_blank')}
                    style={{ fontSize: 12, fontWeight: 700, borderRadius: 6, padding: '6px 10px', cursor: 'pointer', color: '#1d4ed8', background: '#eff6ff', border: '1px solid #bfdbfe', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {show.title || '공연'} 티켓 관리로 이동 ↗
                  </button>
                ))}
              </div>
              <div style={{ display: 'flex', gap: 10 }}>
                <button type="button" className="btn-secondary" onClick={onClose} style={{ flex: 2, margin: 0 }}>닫기</button>
                <button type="button" className="btn-secondary" onClick={() => setEditing(true)} style={{ flex: 1, margin: 0 }}>편집</button>
              </div>
            </div>
          </>
        ) : (
          <>
            <input type="text" value={query} onChange={e => setQuery(e.target.value)} placeholder="공연명·항목·메모·금액으로 검색" aria-label="지출 검색"
              style={{ width: '100%', boxSizing: 'border-box', padding: '10px 12px', borderRadius: 8, border: '1px solid #cbd5e1', fontSize: 14 }} />
            <div style={{ fontSize: 11, color: '#94a3b8' }}>공연 정산에 기록한 지출입니다. 이 거래로 정산한 지출을 모두 체크하세요. 금액이 같은 지출이 위에 나옵니다.</div>
            <div style={{ overflowY: 'auto', display: 'grid', minHeight: 80 }}>
              {rows.length === 0 && <div style={{ padding: '24px 0', textAlign: 'center', color: '#94a3b8', fontSize: 13 }}>공연 정산에 기록된 지출이 없습니다.</div>}
              {rows.length > 0 && visible.length === 0 && <div style={{ padding: '24px 0', textAlign: 'center', color: '#94a3b8', fontSize: 13 }}>조건에 맞는 지출이 없습니다.</div>}
              {visible.map(row => (
                <label key={row.key} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 4px', borderTop: '1px dashed #f1f5f9', fontSize: 12, color: row.linkedElsewhere ? '#94a3b8' : '#1e293b', cursor: row.linkedElsewhere ? 'default' : 'pointer' }}>
                  <input type="checkbox" checked={selected.has(row.key)} disabled={saving || row.linkedElsewhere} onChange={() => toggle(row)} />
                  {rowText(row)}
                  {row.exact && !row.linkedElsewhere && <span style={{ padding: '2px 7px', borderRadius: 8, background: '#eff6ff', border: '1px solid #bfdbfe', color: '#1d4ed8', fontSize: 10, fontWeight: 800, whiteSpace: 'nowrap' }}>금액 일치</span>}
                  {amountCell(row)}
                </label>
              ))}
            </div>
            <div style={{ borderTop: '1px solid #e2e8f0', paddingTop: 10, display: 'grid', gap: 8 }}>
              {compareLine(selectedRows.length, selectedTotal)}
              {error && <div className="text-red" style={{ fontSize: 13 }}>{error}</div>}
              <div style={{ display: 'flex', gap: 10 }}>
                <button type="button" className="btn-secondary" disabled={saving}
                  onClick={() => { if (linkedRows.length > 0) { setSelected(new Set(linkedRows.map(r => r.key))); setQuery(''); setError(''); setEditing(false); } else onClose(); }}
                  style={{ flex: 1, margin: 0 }}>{linkedRows.length > 0 ? '편집 취소' : '닫기'}</button>
                <button type="button" className="btn-primary" disabled={saving || !dirty} onClick={submit} style={{ flex: 2, margin: 0, opacity: saving || !dirty ? 0.6 : 1 }}>{saving ? '저장 중…' : '연결 저장'}</button>
              </div>
            </div>
          </>
        )}
      </div>

      {fullImage && <ImageFullView src={fullImage} onClose={() => setFullImage(null)} />}
      {receipt && (
        <div onClick={e => { e.stopPropagation(); setReceipt(null); }} style={{ position: 'fixed', inset: 0, zIndex: 300, background: 'rgba(15, 23, 42, .7)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
          <div onClick={e => e.stopPropagation()} style={{ background: '#fff', borderRadius: 14, padding: 14, maxWidth: 'min(92vw, 560px)', maxHeight: '90vh', display: 'flex', flexDirection: 'column', gap: 10, overflow: 'auto' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
              <strong style={{ fontSize: 13, overflowWrap: 'anywhere' }}>증빙 · {receipt.title}</strong>
              <button type="button" aria-label="닫기" onClick={() => setReceipt(null)} style={{ border: 'none', background: 'none', fontWeight: 800, color: '#64748b', cursor: 'pointer', fontSize: 14 }}>✕</button>
            </div>
            {receipt.loading ? (
              <div style={{ padding: 30, textAlign: 'center', color: '#64748b', fontSize: 13 }}>불러오는 중…<div className="loading-hint" style={{ marginTop: 8 }}>로딩이 오래 걸리면 새로고침해 주세요.</div></div>
            ) : receipt.images.length > 0 ? (
              <>
                <img src={receipt.images[receipt.index]?.image} alt={`지출 증빙 ${receipt.index + 1}`} title="눌러서 전체 보기" onClick={() => setFullImage(receipt.images[receipt.index]?.image)} style={{ maxWidth: '100%', maxHeight: '64vh', objectFit: 'contain', borderRadius: 8, cursor: 'zoom-in' }} />
                <button type="button" onClick={() => setFullImage(receipt.images[receipt.index]?.image)} style={{ alignSelf: 'flex-start', padding: '6px 12px', borderRadius: 8, border: '1px solid #cbd5e1', background: '#fff', color: '#334155', fontSize: 12, fontWeight: 800, cursor: 'pointer' }}>⛶ 전체 보기</button>
                {receipt.images.length > 1 && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    {receipt.images.map((item, index) => (
                      <button key={`${item.name}-${index}`} type="button" aria-label={`증빙 사진 ${index + 1} 보기`} onClick={() => setReceipt(prev => ({ ...prev, index }))}
                        style={{ width: 54, height: 54, padding: 0, borderRadius: 7, overflow: 'hidden', border: index === receipt.index ? '2px solid #2563eb' : '1px solid #cbd5e1', background: '#fff', cursor: 'pointer' }}>
                        <img src={item.image} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                      </button>
                    ))}
                  </div>
                )}
                <div style={{ fontSize: 11, color: '#94a3b8' }}>{receipt.index + 1} / {receipt.images.length} · 증빙 추가·삭제는 티켓 관리의 공연 정산에서 할 수 있습니다.</div>
              </>
            ) : (
              <div style={{ padding: 30, textAlign: 'center', color: '#b91c1c', fontSize: 13 }}>증빙을 불러오지 못했습니다. 네트워크를 확인하고 다시 열어 주세요.</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
