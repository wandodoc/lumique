import { useMemo, useState } from 'react';
import { firebaseStorage } from '../utils/firebaseStorage';
import { netAmountOf } from '../utils/calculations';

// 입출금 거래 1건을 공연 정산 지출(여러 건 가능)과 연결하는 창.
// 공연 정산 화면의 "거래 연결"과 같은 데이터(지출의 tx 필드)를 쓴다.
const won = (n) => `${Math.round(Number(n) || 0).toLocaleString()}원`;
const categoryOf = (e) => (String(e?.category ?? '').trim() || String(e?.label || '').split('_')[0].trim() || '기타');
const memoOf = (e) => (e?.memo !== undefined ? String(e.memo) : String(e?.label || '').split('_').slice(1).join('_'));
const keyOf = (show, e) => `${show.id}::${e.id}`;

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

  const [selected, setSelected] = useState(() => new Set(rows.filter(r => r.linkedHere).map(r => r.key)));
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const q = query.replace(/\s+/g, '').toLowerCase();
  const digits = q.replace(/[^0-9]/g, '');
  const visible = rows.filter(r => {
    if (!q) return true;
    const text = `${r.show.title || ''}${categoryOf(r.e)}${memoOf(r.e)}${r.e.paidBy || ''}${r.e.date || ''}`.replace(/\s+/g, '').toLowerCase();
    return text.includes(q) || (digits && String(Math.round(r.amount)).includes(digits));
  }).slice(0, 80);

  const selectedRows = rows.filter(r => selected.has(r.key));
  const selectedTotal = selectedRows.reduce((sum, r) => sum + r.amount, 0);
  const initialKeys = rows.filter(r => r.linkedHere).map(r => r.key).sort().join('|');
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

  return (
    <div className="modal-overlay" onClick={() => { if (!saving) onClose(); }}>
      <div className="modal-sheet" style={{ maxWidth: 560, display: 'flex', flexDirection: 'column', gap: 10, maxHeight: '88vh' }} onClick={e => e.stopPropagation()}>
        <div className="modal-handle" />
        <div>
          <h3 style={{ fontSize: 18, fontWeight: 800, margin: 0 }}>공연 지출 연결</h3>
          <div style={{ marginTop: 4, fontSize: 13, color: '#475569', overflowWrap: 'anywhere' }}>
            {String(tx.datetime || '').slice(0, 16)} · <b>{tx.description || '(내용 없음)'}</b> · <b>{won(gross)}</b>
          </div>
          {offset > 0 ? (
            <div style={{ marginTop: 4, fontSize: 12, color: '#1d4ed8', fontWeight: 700 }}>다시 입금된 {won(offset)}을 빼고 실제 {won(txAmount)}으로 비교합니다.</div>
          ) : (
            <div style={{ marginTop: 4, fontSize: 11, color: '#94a3b8' }}>넉넉히 출금한 뒤 일부를 다시 입금했다면, 그 입금 거래를 열어 '상계 거래 연결'로 이 출금과 묶어 주세요. 그 금액을 뺀 실제 금액으로 비교합니다.</div>
          )}
        </div>
        <input type="text" value={query} onChange={e => setQuery(e.target.value)} placeholder="공연명·항목·메모·금액으로 검색" aria-label="지출 검색"
          style={{ width: '100%', boxSizing: 'border-box', padding: '10px 12px', borderRadius: 8, border: '1px solid #cbd5e1', fontSize: 14 }} />
        <div style={{ fontSize: 11, color: '#94a3b8' }}>공연 정산에 기록한 지출입니다. 이 거래로 정산한 지출을 모두 체크하세요. 금액이 같은 지출이 위에 나옵니다.</div>
        <div style={{ overflowY: 'auto', display: 'grid', minHeight: 80 }}>
          {rows.length === 0 && <div style={{ padding: '24px 0', textAlign: 'center', color: '#94a3b8', fontSize: 13 }}>공연 정산에 기록된 지출이 없습니다.</div>}
          {rows.length > 0 && visible.length === 0 && <div style={{ padding: '24px 0', textAlign: 'center', color: '#94a3b8', fontSize: 13 }}>조건에 맞는 지출이 없습니다.</div>}
          {visible.map(row => {
            const memo = memoOf(row.e);
            return (
              <label key={row.key} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 4px', borderTop: '1px dashed #f1f5f9', fontSize: 12, color: row.linkedElsewhere ? '#94a3b8' : '#1e293b', cursor: row.linkedElsewhere ? 'default' : 'pointer' }}>
                <input type="checkbox" checked={selected.has(row.key)} disabled={saving || row.linkedElsewhere} onChange={() => toggle(row)} />
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: 'block', fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{categoryOf(row.e)}{memo ? ` · ${memo}` : ''}</span>
                  <span style={{ display: 'block', marginTop: 2, fontSize: 11, color: '#64748b', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {row.show.title || '(공연명 없음)'}{row.e.date ? ` · ${row.e.date}` : ''}{String(row.e.paidBy || '').trim() ? ` · 선결제 ${String(row.e.paidBy).trim()}` : ''}
                    {row.linkedElsewhere && <span style={{ color: '#b45309', fontWeight: 700 }}> · 다른 거래에 연결됨</span>}
                  </span>
                </span>
                {row.exact && !row.linkedElsewhere && <span style={{ padding: '2px 7px', borderRadius: 8, background: '#eff6ff', border: '1px solid #bfdbfe', color: '#1d4ed8', fontSize: 10, fontWeight: 800, whiteSpace: 'nowrap' }}>금액 일치</span>}
                <span style={{ fontWeight: 800, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{won(row.amount)}</span>
              </label>
            );
          })}
        </div>
        <div style={{ borderTop: '1px solid #e2e8f0', paddingTop: 10, display: 'grid', gap: 8 }}>
          <div style={{ fontSize: 12, color: '#475569', fontVariantNumeric: 'tabular-nums' }}>
            선택 {selectedRows.length}건 · 합계 <b>{won(selectedTotal)}</b> / {offset > 0 ? '실제 금액' : '거래 금액'} {won(txAmount)}
            {selectedRows.length > 0 && (selectedTotal === txAmount
              ? <span style={{ color: '#047857', fontWeight: 800 }}> · 일치</span>
              : <span style={{ color: '#b45309', fontWeight: 800 }}> · 차이 {won(Math.abs(txAmount - selectedTotal))}</span>)}
          </div>
          {error && <div className="text-red" style={{ fontSize: 13 }}>{error}</div>}
          <div style={{ display: 'flex', gap: 10 }}>
            <button type="button" className="btn-secondary" disabled={saving} onClick={onClose} style={{ flex: 1, margin: 0 }}>닫기</button>
            <button type="button" className="btn-primary" disabled={saving || !dirty} onClick={submit} style={{ flex: 2, margin: 0, opacity: saving || !dirty ? 0.6 : 1 }}>{saving ? '저장 중…' : '연결 저장'}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
