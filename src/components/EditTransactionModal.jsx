import { useState, useEffect, useMemo } from 'react';
import { useApp } from '../context/AppContext';
import { useAuth } from '../context/AuthContext';
import { formatKRW, normalizeCategory, buildOffsetGroups, offsetNeighborIds } from '../utils/calculations';

import { INCOME_CATEGORIES, EXPENSE_CATEGORIES } from '../data/constants';
const PARTS = ['VOIX', 'DANCE', 'SESSION', '공통'];

const newSplitItem = (type) => ({
  desc: '',
  amount: '',
  category: type === 'income' ? '회비수익' : '임차료',
  part: '공통',
  memberId: ''
});

import TxReceiptSection, { txReceiptKey } from './TxReceiptSection';
import { firebaseStorage } from '../utils/firebaseStorage';

export default function EditTransactionModal({ tx, onClose, expenseLinkCount = 0, onLinkExpenses = null }) {
  const { state, dispatch } = useApp();
  const { runWithAdmin } = useAuth();
  const { members, transactions } = state;
  // 이 거래와 연결된 정산 지출이 있는 공연들 (티켓 관리로 바로 이동하는 버튼용)
  const linkedShows = useMemo(
    () => (state.shows || []).filter(show => (Array.isArray(show?.settlement?.expenses) ? show.settlement.expenses : []).some(e => e?.tx?.id === tx?.id)),
    [state.shows, tx]
  );

  const [formData, setFormData] = useState({
    category: '',
    part: '공통',
    datetime: '',
    description: '',
    memberId: '',
    note: '',
    linkedTxId: ''
  });

  const [splitItems, setSplitItems] = useState([]); // 분할 항목
  const [showSplit, setShowSplit] = useState(false);
  const [showLinkPanel, setShowLinkPanel] = useState(false);
  const [linkSearch, setLinkSearch] = useState('');
  // 이 거래에 직접 붙인 증빙 사진 수. 사진 추가·삭제는 즉시 저장되므로, 이 창의 저장 버튼이 옛 값으로 되돌리지 않게 따로 들고 있는다.
  const [receiptCount, setReceiptCount] = useState(() => Number(tx?.receiptCount) || 0);
  const changeReceiptCount = (count) => {
    setReceiptCount(count);
    const latest = transactions.find(x => x.id === tx.id) || tx;
    dispatch({ type: 'UPDATE_TRANSACTION', tx: { ...latest, receipt: count > 0, receiptCount: count } });
  };
  // 상계 거래는 여러 건을 묶을 수 있고, 이미 상계된 거래의 남은 잔액과도 묶을 수 있다.
  // 저장 형태: 상대 거래가 다른 곳에 묶여 있지 않으면 그쪽 linkedTxId가 이 거래를 가리키고,
  // 이미 다른 묶음에 속한 상대는 건드리지 않고 이 거래 쪽(linkedTxId / linkedTxIds)에만 연결을 적는다.
  const partnerIdsOf = (target, list) => offsetNeighborIds(target, list);
  const [linkedIds, setLinkedIds] = useState(() => partnerIdsOf(tx, transactions));
  const [initialLinkedIds] = useState(() => partnerIdsOf(tx, transactions));

  useEffect(() => {
    if (tx) {
      setFormData({
        category: tx.category ? normalizeCategory(tx.category, tx.type) : (tx.type === 'income' ? '회비수익' : '임차료'),
        part: tx.part || '공통',
        datetime: tx.datetime ? tx.datetime.slice(0, 16) : '',
        description: tx.description || '',
        memberId: tx.memberId || '',
        note: tx.note || '',
        linkedTxId: tx.linkedTxId || ''
      });
      const sanitizedSplitItems = (tx.splitItems || []).map(item => ({
        ...item,
        category: item.category ? normalizeCategory(item.category, tx.type) : (tx.type === 'income' ? '회비수익' : '임차료')
      }));
      setSplitItems(sanitizedSplitItems);
      setShowSplit(!!(tx.splitItems && tx.splitItems.length > 0));
    }
  }, [tx]);

  // 분할 항목 합계
  const splitTotal = splitItems.reduce((s, it) => s + (Number(it.amount) || 0), 0);
  const splitRemaining = tx ? tx.amount - splitTotal : 0;

  // 거래가 완전히 다른 건에 상계되어 있는지 확인
  const isAlreadyLinked = (t, currentTxId) => {
    if (t.linkedTxId && t.linkedTxId !== currentTxId) return true;
    if (t.splitItems && t.splitItems.some(it => it.linkedTxId && it.linkedTxId !== currentTxId)) return true;
    return false;
  };

  // 지금 저장돼 있는 묶음 (이 거래의 연결을 뺀 상태) — 후보의 "남은 잔액" 계산용
  const groupsWithoutThis = useMemo(() => {
    if (!tx) return new Map();
    const stripped = transactions.map(x => {
      if (x.id === tx.id) return { ...x, linkedTxId: '', linkedTxIds: [] };
      const ids = Array.isArray(x.linkedTxIds) ? x.linkedTxIds.filter(id => id !== tx.id) : [];
      return { ...x, linkedTxId: x.linkedTxId === tx.id ? '' : x.linkedTxId, linkedTxIds: ids };
    });
    return buildOffsetGroups(stripped);
  }, [transactions, tx]);
  // 후보가 상계에 내놓을 수 있는 금액: 묶음이 없으면 전액, 묶음이 있으면 그 묶음에 남은 잔액(같은 방향일 때만).
  const availableOf = (t) => {
    const group = groupsWithoutThis.get(t.id);
    if (!group) return Number(t.amount) || 0;
    const sameSide = (group.net > 0 ? 'income' : 'expense') === (t.type === 'income' ? 'income' : 'expense');
    return group.net !== 0 && sameSide ? Math.abs(group.net) : 0;
  };

  // 상계 후보: 금액이 달라도, 이미 상계된 거래라도 잔액이 남아 있으면 고를 수 있다.
  // 금액(남은 잔액)이 같은 거래 → 거래자명이 같은 거래 → 날짜가 가까운 거래 순으로 보여 준다.
  const linkedCandidates = useMemo(() => {
    if (!tx) return [];
    const baseTime = Date.parse(String(tx.datetime || '').slice(0, 10)) || 0;
    const gap = (t) => Math.abs((Date.parse(String(t.datetime || '').slice(0, 10)) || 0) - baseTime);
    const sameName = (t) => String(t.description || '').trim() === String(tx.description || '').trim();
    const seenGroups = new Set();
    return transactions
      .filter(t => t.id !== tx.id && t.type !== tx.type)
      .filter(t => !(t.splitItems && t.splitItems.some(it => it.linkedTxId && it.linkedTxId !== tx.id)))
      .filter(t => initialLinkedIds.includes(t.id) || availableOf(t) > 0)
      // 한 묶음에서는 대표 거래 하나만 후보로 보여 준다 (같은 잔액이 여러 줄로 나오지 않게)
      .filter(t => {
        if (initialLinkedIds.includes(t.id)) return true;
        const group = groupsWithoutThis.get(t.id);
        if (!group) return true;
        if (group.repId !== t.id || seenGroups.has(group)) return false;
        seenGroups.add(group);
        return true;
      })
      .sort((a, b) => (Number(availableOf(b) === tx.amount) - Number(availableOf(a) === tx.amount)) || (Number(sameName(b)) - Number(sameName(a))) || (gap(a) - gap(b)));
  }, [transactions, tx, groupsWithoutThis]);

  const filteredCandidates = useMemo(() => {
    if (!linkSearch) return linkedCandidates;
    return linkedCandidates.filter(t =>
      t.description.includes(linkSearch) || t.datetime.includes(linkSearch)
    );
  }, [linkedCandidates, linkSearch]);

  const getTransactionDesc = (id) => {
    const t = transactions.find(t => t.id === id);
    return t ? t.description : '알 수 없음';
  };

  const getTransactionAmount = (id) => {
    const t = transactions.find(t => t.id === id);
    return t ? t.amount : 0;
  };

  const getCandidatesForAmount = (amount, excludeId) => {
    const amt = Number(amount) || 0;
    
    // 후보: 나와 반대 타입이고, (연결 안 된 것이거나, 현재 거래에 이미 연결된 것)
    const candidates = transactions.filter(t =>
      t.id !== excludeId &&
      t.type !== tx.type &&
      !isAlreadyLinked(t, excludeId)
    );

    // 정렬: 금액이 완전히 일치하는 것 우선, 그 다음 최신순
    return candidates.sort((a, b) => {
      const aMatch = Math.abs(a.amount) === amt;
      const bMatch = Math.abs(b.amount) === amt;
      if (aMatch && !bMatch) return -1;
      if (!aMatch && bMatch) return 1;
      return new Date(b.datetime) - new Date(a.datetime);
    });
  };

  const handleAutoReconcile = () => {
    const matchedIds = new Set(splitItems.map(it => it.linkedTxId).filter(Boolean));
    const newItems = splitItems.map(item => {
      if (item.linkedTxId) return item;
      const amt = Number(item.amount) || 0;
      if (amt <= 0) return item;
      const match = transactions.find(t =>
        t.id !== tx.id &&
        Math.abs(t.amount) === amt &&
        t.type !== tx.type &&
        !isAlreadyLinked(t, tx.id) &&
        !matchedIds.has(t.id)
      );
      if (match) {
        matchedIds.add(match.id);
        return { ...item, linkedTxId: match.id };
      }
      return item;
    });
    setSplitItems(newItems);
  };

  const linkedTxs = useMemo(
    () => linkedIds.map(id => transactions.find(x => x.id === id)).filter(Boolean),
    [linkedIds, transactions]
  );
  // 지금 고른 상대들과 묶었을 때 이 묶음에 남는 금액 (+면 입금, −면 출금이 남는다)
  const previewNet = useMemo(() => {
    if (!tx || linkedIds.length === 0) return null;
    const simulated = transactions.map(x => {
      if (x.id === tx.id) return { ...x, linkedTxId: '', linkedTxIds: linkedIds };
      const ids = Array.isArray(x.linkedTxIds) ? x.linkedTxIds.filter(id => id !== tx.id) : [];
      return { ...x, linkedTxId: x.linkedTxId === tx.id ? '' : x.linkedTxId, linkedTxIds: ids };
    });
    return buildOffsetGroups(simulated).get(tx.id)?.net ?? null;
  }, [transactions, tx, linkedIds]);
  const toggleLinked = (id) => setLinkedIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));

  const handleSubmit = (e) => {
    e.preventDefault();
    if (!formData.datetime || !formData.description) {
      return alert('필수 항목(날짜, 적요)을 입력해주세요.');
    }
    if (showSplit && splitTotal > tx.amount) {
      return alert(`분할 항목 합계(${formatKRW(splitTotal)})가 총 금액(${formatKRW(tx.amount)})을 초과합니다.`);
    }

    runWithAdmin(() => {
      // 상대가 다른 거래를 주 연결로 갖고 있지 않으면 그쪽에서 이 거래를 가리키게 할 수 있다.
      const canPointBack = (id) => { const p = transactions.find(x => x.id === id); return Boolean(p) && (!p.linkedTxId || p.linkedTxId === tx.id); };
      const normalizedCategory = normalizeCategory(formData.category, tx.type);
      const updated = {
        ...tx,
        ...formData,
        // 주 연결: 다른 묶음에 속하지 않은(서로 가리킬 수 있는) 상대를 우선하고, 없으면 첫 상대.
        linkedTxId: linkedIds.find(id => canPointBack(id)) || linkedIds[0] || '',
        linkedTxIds: [],
        receipt: receiptCount > 0,
        receiptCount,
        category: normalizedCategory,
        amount: tx.amount, // 금액은 원본 유지
        splitItems: showSplit 
          ? splitItems.filter(it => it.desc || it.amount).map(it => ({
              ...it,
              category: normalizeCategory(it.category, tx.type)
            }))
          : []
      };

      // 연결 상대에도 역방향 링크 처리 준비
      const newLinkedIds = new Set(updated.splitItems.map(it => it.linkedTxId).filter(Boolean));
      const oldLinkedIds = new Set((tx.splitItems || []).map(it => it.linkedTxId).filter(Boolean));

      // 이미 다른 묶음에 속한 상대는 그쪽 데이터를 바꾸지 않고 이 거래의 추가 연결(linkedTxIds)에만 적는다.
      updated.linkedTxIds = linkedIds.filter(id => id !== updated.linkedTxId && !canPointBack(id));
      linkedIds.forEach(id => newLinkedIds.add(id));
      initialLinkedIds.forEach(id => oldLinkedIds.add(id));
      if (tx.linkedTxId) oldLinkedIds.add(tx.linkedTxId);

      const batchUpdates = [];
      transactions.forEach(t => {
        if (linkedIds.includes(t.id) && !canPointBack(t.id)) {
          return; // 다른 묶음의 거래: 그대로 둔다
        }
        if (newLinkedIds.has(t.id)) {
          const matchingSplit = updated.splitItems.find(it => it.linkedTxId === t.id);
          const newCategory = matchingSplit ? matchingSplit.category : (linkedIds.includes(t.id) ? updated.category : t.category);
          const linkMemo = updated.note ? updated.note : updated.description;
          
          if (t.linkedTxId !== tx.id || t.category !== newCategory || t.note !== linkMemo) {
            batchUpdates.push({ id: t.id, linkedTxId: tx.id, category: newCategory, note: linkMemo });
          }
        } else if (oldLinkedIds.has(t.id)) {
          const extra = Array.isArray(t.linkedTxIds) && t.linkedTxIds.includes(tx.id);
          if (t.linkedTxId === tx.id || extra) {
            batchUpdates.push({ id: t.id, ...(t.linkedTxId === tx.id ? { linkedTxId: '' } : {}), ...(extra ? { linkedTxIds: t.linkedTxIds.filter(id => id !== tx.id) } : {}) });
          }
        }
      });

      // 스토어 디스패치 → AppContext가 Firestore에 저장한다 (로컬 저장소에는 쓰지 않는다)
      dispatch({ type: 'UPDATE_TRANSACTION', tx: updated });
      if (batchUpdates.length > 0) {
        dispatch({ type: 'BATCH_UPDATE_TRANSACTIONS', updates: batchUpdates });
      }


      onClose();
    });
  };

  const handleDelete = () => {
    if (window.confirm('정말 이 내역을 삭제하시겠습니까?')) {
      runWithAdmin(() => {
        dispatch({ type: 'DELETE_TRANSACTION', id: tx.id });
        if (receiptCount > 0) firebaseStorage.deleteReceipt(txReceiptKey(tx.id)).catch(() => {});
        onClose();
      });
    }
  };

  if (!tx) return null;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-sheet" onClick={e => e.stopPropagation()}>
        <div className="modal-handle" />

        {/* 헤더 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
          <h3 style={{ fontSize: 18, fontWeight: 800, margin: 0 }}>거래 내역 수정</h3>
          <span className={`badge ${tx.type === 'income' ? 'badge-success' : 'badge-danger'}`} style={{ fontSize: 12 }}>
            {tx.type === 'income' ? '입금' : '출금'}
          </span>
          <strong style={{ marginLeft: 'auto', color: tx.type === 'income' ? 'var(--green-600, #16a34a)' : 'var(--red-500)', fontSize: 16 }}>
            {tx.type === 'income' ? '+' : '-'}{formatKRW(tx.amount)}
          </strong>
        </div>

        <form onSubmit={handleSubmit} className="add-form" style={{ display: 'flex', flexDirection: 'column', gap: 16, maxHeight: 'calc(100vh - 140px)', overflowY: 'auto', paddingBottom: 20 }}>

          <div className="modal-form-row">
            <div style={{ flex: 1 }}>
              <label>분류</label>
              <select value={formData.category} onChange={e => setFormData({ ...formData, category: e.target.value })}>
                <optgroup label="수입 분류">
                  {INCOME_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
                </optgroup>
                <optgroup label="지출 분류">
                  {EXPENSE_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
                </optgroup>
              </select>
            </div>
            <div style={{ flex: 1 }}>
              <label>파트</label>
              <select value={formData.part} onChange={e => setFormData({ ...formData, part: e.target.value })}>
                {PARTS.map(p => <option key={p} value={p}>{p}</option>)}
              </select>
            </div>
          </div>

          <div className="modal-form-row">
            <div style={{ flex: 1 }}>
              <label>일시</label>
              <input type="datetime-local" value={formData.datetime} onChange={e => setFormData({ ...formData, datetime: e.target.value })} required />
            </div>
            <div style={{ flex: 1 }}>
              <label>연결된 회원 (선택)</label>
              <select value={formData.memberId} onChange={e => setFormData({ ...formData, memberId: e.target.value })}>
                <option value="">-- 미지정 (비회원) --</option>
                {members.map(m => <option key={m.id} value={m.id}>{m.name} ({m.part})</option>)}
              </select>
            </div>
          </div>

          <div className="modal-form-row">
            <div style={{ flex: 1 }}>
              <label>적요 (내용)</label>
              <input type="text" value={formData.description} onChange={e => setFormData({ ...formData, description: e.target.value })} required />
            </div>
            <div style={{ flex: 1 }}>
              <label>비고 (메모)</label>
              <input type="text" value={formData.note} onChange={e => setFormData({ ...formData, note: e.target.value })} placeholder="메모 입력" />
            </div>
          </div>

          {/* ── 분할 기록 ── */}
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <label style={{ margin: 0 }}>📂 분할 기록</label>
              <button type="button"
                style={{ fontSize: 12, color: 'var(--blue-500)', background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}
                onClick={() => {
                  setShowSplit(!showSplit);
                  if (!showSplit && splitItems.length === 0) setSplitItems([newSplitItem(tx.type)]);
                }}>
                {showSplit ? '접기' : '여러 항목으로 나누기'}
              </button>
            </div>

            {showSplit && (
              <div style={{ border: '1px solid var(--slate-200)', borderRadius: 10, overflow: 'hidden' }}>
                {/* 잔액 표시 */}
                <div style={{ padding: '8px 12px', background: splitRemaining < 0 ? '#fef2f2' : splitRemaining === 0 ? '#f0fdf4' : 'var(--slate-50)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12, borderBottom: '1px solid var(--slate-200)', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ color: 'var(--slate-500)' }}>
                    분할 합계: <strong>{formatKRW(splitTotal)}</strong> 
                    <span style={{ color: splitRemaining < 0 ? 'var(--red-500)' : splitRemaining === 0 ? '#16a34a' : 'var(--slate-600)', marginLeft: 8 }}>
                      ({splitRemaining === 0 ? '정확히 배분됨' : splitRemaining < 0 ? `${formatKRW(-splitRemaining)} 초과` : `잔여: ${formatKRW(splitRemaining)}`})
                    </span>
                  </span>
                  {splitItems.length > 0 && (
                    <button
                      type="button"
                      onClick={handleAutoReconcile}
                      style={{ fontSize: 11, background: '#f0fdf4', border: '1px solid #bbf7d0', color: '#16a34a', padding: '3px 8px', borderRadius: 4, cursor: 'pointer', fontWeight: 600 }}
                    >
                      ⚡ 일치 거래 자동 상계
                    </button>
                  )}
                </div>

                {/* 항목 목록 */}
                {splitItems.map((item, idx) => (
                  <div key={idx} style={{ padding: '10px 12px', borderBottom: '1px solid var(--slate-100)', display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div className="split-item-inputs">
                      <input type="text" placeholder="항목명" value={item.desc}
                        onChange={e => { const arr = [...splitItems]; arr[idx] = { ...arr[idx], desc: e.target.value }; setSplitItems(arr); }} />
                      <input type="number" placeholder="금액" value={item.amount}
                        onChange={e => { const arr = [...splitItems]; arr[idx] = { ...arr[idx], amount: e.target.value }; setSplitItems(arr); }} />
                      <button type="button" onClick={() => setSplitItems(splitItems.filter((_, i) => i !== idx))}
                        style={{ color: 'var(--red-400)', background: 'none', border: 'none', cursor: 'pointer', fontSize: 16, padding: '0 4px' }}>✕</button>
                    </div>
                    <div className="split-item-selects">
                      <select value={item.category}
                        onChange={e => { const arr = [...splitItems]; arr[idx] = { ...arr[idx], category: e.target.value }; setSplitItems(arr); }}>
                        <optgroup label="수입 분류">
                          {INCOME_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
                        </optgroup>
                        <optgroup label="지출 분류">
                          {EXPENSE_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
                        </optgroup>
                      </select>
                      <select value={item.part}
                        onChange={e => { const arr = [...splitItems]; arr[idx] = { ...arr[idx], part: e.target.value }; setSplitItems(arr); }}>
                        {PARTS.map(p => <option key={p} value={p}>{p}</option>)}
                      </select>
                      <select value={item.memberId}
                        onChange={e => { const arr = [...splitItems]; arr[idx] = { ...arr[idx], memberId: e.target.value }; setSplitItems(arr); }}>
                        <option value="">회원 없음</option>
                        {members.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
                      </select>
                    </div>
                    
                     <div style={{ display: 'flex', gap: 8, alignItems: 'center', background: '#f8fafc', padding: '6px 10px', borderRadius: 6, border: '1px dashed var(--slate-200)', marginTop: 4 }}>
                      <span style={{ fontSize: 11, color: 'var(--slate-500)', whiteSpace: 'nowrap' }}>🔗 상계 거래:</span>
                      {item.linkedTxId ? (
                        <div style={{ display: 'flex', justifyContent: 'space-between', width: '100%', alignItems: 'center', gap: 4 }}>
                          <span style={{ fontSize: 11, fontWeight: 600, color: '#16a34a', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 180 }}>
                            {(() => {
                              const t = transactions.find(x => x.id === item.linkedTxId);
                              if (!t) return '알 수 없음';
                              const typeLabel = t.type === 'income' ? '입금' : '출금';
                              return `[${typeLabel}] ${t.description} (${formatKRW(t.amount)})`;
                            })()}
                          </span>
                          <button type="button" style={{ color: 'var(--red-500)', background: 'none', border: 'none', cursor: 'pointer', fontSize: 11, padding: 0, marginLeft: 'auto', fontWeight: 600 }}
                            onClick={() => {
                              const arr = [...splitItems];
                              arr[idx] = { ...arr[idx], linkedTxId: '' };
                              setSplitItems(arr);
                            }}>해제</button>
                        </div>
                      ) : (
                        <select
                          style={{ flex: 1, fontSize: 11, padding: '2px 4px', border: '1px solid var(--slate-200)', borderRadius: 4, background: 'white' }}
                          value={item.linkedTxId || ''}
                          onChange={e => {
                            const arr = [...splitItems];
                            arr[idx] = { ...arr[idx], linkedTxId: e.target.value };
                            setSplitItems(arr);
                          }}
                        >
                          <option value="">-- 연결 안 함 --</option>
                          {getCandidatesForAmount(item.amount, tx.id).map(t => (
                            <option key={t.id} value={t.id}>
                              [{t.type === 'income' ? '입금' : '출금'}] {t.description} ({t.datetime.slice(5, 10)}) - {formatKRW(t.amount)}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                  </div>
                ))}

                <div style={{ display: 'flex', gap: 8 }}>
                  <button type="button" onClick={() => setSplitItems([...splitItems, newSplitItem(tx.type)])}
                    style={{ flex: 1, padding: '10px', background: '#f8fafc', border: '1px dashed #cbd5e1', borderRadius: 8, cursor: 'pointer', color: 'var(--blue-600)', fontSize: 13, fontWeight: 600 }}>
                    + 항목 추가
                  </button>
                  <button type="button" onClick={() => {
                    const parts = window.prompt("몇 등분으로 나눌까요? (예: 14)\n분할된 금액과 일치하는 상계 후보를 자동으로 찾아 연결합니다.");
                    const n = parseInt(parts);
                    if (isNaN(n) || n <= 0) return;
                    
                    const amountPerPart = Math.floor(tx.amount / n);
                    
                    // 현재 이미 사용중인(다른 splitItem에 연결된) ID들을 제외
                    const usedIds = new Set(splitItems.map(it => it.linkedTxId).filter(Boolean));
                    
                    // 상계 후보 찾기
                    const candidates = transactions.filter(t => 
                      t.id !== tx.id && 
                      Math.abs(t.amount) === amountPerPart && 
                      t.type !== tx.type && 
                      !isAlreadyLinked(t, tx.id) &&
                      !usedIds.has(t.id)
                    );
                    
                    const newItems = [];
                    for (let i = 0; i < n; i++) {
                      const candidate = candidates[i];
                      newItems.push({
                        ...newSplitItem(tx.type),
                        amount: amountPerPart.toString(),
                        linkedTxId: candidate ? candidate.id : '',
                        desc: candidate ? candidate.description : '',
                        memberId: candidate && candidate.memberId ? candidate.memberId : '',
                        category: tx.category // 원본 거래의 분류를 상속
                      });
                    }
                    setSplitItems([...splitItems, ...newItems]);
                    alert(`${n}등분 완료 (항목당 ${amountPerPart}원)!\n매칭된 상대 거래: ${Math.min(n, candidates.length)}건`);
                  }}
                    style={{ flex: 1, padding: '10px', background: '#e0e7ff', border: '1px solid #c7d2fe', borderRadius: 8, cursor: 'pointer', color: 'var(--indigo-600)', fontSize: 13, fontWeight: 600 }}>
                    ✨ 1/N 일괄 상계 매칭
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* ── 상계 연결 (여러 건 가능) ── */}
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <label style={{ margin: 0 }}>🔗 상계 거래 연결{linkedTxs.length > 0 ? ` (${linkedTxs.length}건)` : ''}</label>
              <button type="button"
                style={{ fontSize: 12, color: 'var(--blue-500)', background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}
                onClick={() => setShowLinkPanel(!showLinkPanel)}>
                {showLinkPanel ? '선택 완료' : (linkedTxs.length > 0 ? '상계 거래 추가·변경' : '상계할 거래 선택')}
              </button>
            </div>

            {linkedTxs.length > 0 && (
              <div style={{ padding: '8px 12px', borderRadius: 8, background: '#fff7ed', border: '1px solid #fed7aa', fontSize: 13, marginBottom: showLinkPanel ? 8 : 0 }}>
                {linkedTxs.map(linked => (
                  <div key={linked.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, padding: '3px 0' }}>
                    <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>🔗 {linked.description} <span style={{ fontSize: 11, color: 'var(--slate-500)' }}>{linked.datetime?.slice(0, 10)}</span></span>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                      <strong style={{ color: linked.type === 'income' ? '#16a34a' : 'var(--red-500)' }}>
                        {linked.type === 'income' ? '+' : '-'}{formatKRW(linked.amount)}
                      </strong>
                      <button type="button" style={{ color: 'var(--red-400)', background: 'none', border: 'none', cursor: 'pointer', fontSize: 11, padding: 0 }}
                        onClick={() => toggleLinked(linked.id)}>해제</button>
                    </span>
                  </div>
                ))}
                {previewNet !== null && (
                  <div style={{ marginTop: 6, paddingTop: 6, borderTop: '1px dashed #fed7aa', fontSize: 12, fontWeight: 700, color: '#9a3412' }}>
                    {previewNet === 0 ? '상계 후 남는 금액 없음 (전액 상계)' : `상계 후 남는 ${previewNet > 0 ? '입금' : '출금'}: ${formatKRW(Math.abs(previewNet))}`}
                  </div>
                )}
              </div>
            )}

            {showLinkPanel && (
              <div style={{ border: '1px solid var(--slate-200)', borderRadius: 10, overflow: 'hidden' }}>
                <div style={{ padding: '8px 10px', background: 'var(--slate-50)', borderBottom: '1px solid var(--slate-200)' }}>
                  <input type="text" placeholder="이름 또는 날짜로 검색..." value={linkSearch}
                    onChange={e => setLinkSearch(e.target.value)}
                    style={{ width: '100%', border: 'none', background: 'transparent', fontSize: 13, outline: 'none' }} />
                </div>
                <div style={{ maxHeight: 200, overflowY: 'auto' }}>
                  {filteredCandidates.length === 0 ? (
                    <div style={{ padding: 20, textAlign: 'center', color: 'var(--slate-400)', fontSize: 13 }}>상계할 수 있는 반대 유형 거래가 없습니다</div>
                  ) : filteredCandidates.map(t => {
                    const checked = linkedIds.includes(t.id);
                    const available = availableOf(t);
                    const partlyUsed = Boolean(groupsWithoutThis.get(t.id)) && available !== Number(t.amount);
                    return (
                      // 이 창의 label·input에는 폼 공통 스타일(세로 배치·전체 폭)이 걸려 있어 div와 고정 크기 체크박스를 쓴다.
                      <div key={t.id} role="checkbox" aria-checked={checked} tabIndex={0}
                        onClick={() => toggleLinked(t.id)}
                        onKeyDown={event => { if (event.key === ' ' || event.key === 'Enter') { event.preventDefault(); toggleLinked(t.id); } }}
                        style={{ padding: '9px 12px', cursor: 'pointer', display: 'flex', flexDirection: 'row', gap: 10, alignItems: 'center', background: checked ? 'var(--blue-50)' : 'transparent', borderBottom: '1px solid var(--slate-100)' }}>
                        <input type="checkbox" checked={checked} readOnly tabIndex={-1} style={{ width: 16, height: 16, flex: '0 0 16px', margin: 0, padding: 0, pointerEvents: 'none' }} />
                        <span style={{ flex: 1, minWidth: 0 }}>
                          <span style={{ display: 'block', fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.description}</span>
                          <span style={{ display: 'block', fontSize: 11, color: 'var(--slate-400)' }}>
                            {t.datetime?.slice(0, 10)}
                            {partlyUsed && <span style={{ color: '#b45309', fontWeight: 700 }}> · 이미 상계됨 · 남은 잔액 {formatKRW(available)}</span>}
                          </span>
                        </span>
                        <strong style={{ color: t.type === 'income' ? '#16a34a' : 'var(--red-500)', fontSize: 13, whiteSpace: 'nowrap', flexShrink: 0 }}>
                          {t.type === 'income' ? '+' : '-'}{formatKRW(t.amount)}
                        </strong>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* ── 이 거래의 증빙 사진 ── */}
          <TxReceiptSection txId={tx.id} count={receiptCount} onCountChange={changeReceiptCount} />

          {/* ── 공연 정산 지출 연결 (출금 거래만) ── */}
          {onLinkExpenses && tx.type !== 'income' && (
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                <label style={{ margin: 0 }}>🎭 공연 지출 연결</label>
                <button type="button" onClick={onLinkExpenses}
                  style={{ fontSize: 12, fontWeight: 700, borderRadius: 6, padding: '5px 10px', cursor: 'pointer', whiteSpace: 'nowrap',
                    ...(expenseLinkCount ? { color: '#047857', background: '#ecfdf5', border: '1px solid #a7f3d0' } : { color: '#475569', background: '#f8fafc', border: '1px solid #cbd5e1' }) }}>
                  {expenseLinkCount ? `${expenseLinkCount}건 연결됨 · 내역 보기` : '연결할 지출 선택'}
                </button>
              </div>
              <div style={{ fontSize: 11, color: 'var(--slate-500)', marginTop: 4 }}>공연 정산에 기록한 지출과 이 출금의 연결 내역·증빙을 봅니다.</div>
              {linkedShows.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                  {linkedShows.map(show => (
                    <button key={show.id} type="button" title="새 탭에서 이 공연의 티켓 관리(공연 정산)를 엽니다" onClick={() => window.open(`/manage/${show.id}?title=${encodeURIComponent(show.title || '')}`, '_blank')}
                      style={{ fontSize: 12, fontWeight: 700, borderRadius: 6, padding: '6px 10px', cursor: 'pointer', color: '#1d4ed8', background: '#eff6ff', border: '1px solid #bfdbfe', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {show.title || '공연'} 티켓 관리로 이동 ↗
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <div style={{ display: 'flex', gap: 10, marginTop: 10 }}>
            <button type="button" className="btn-secondary" style={{ flex: 1, color: 'var(--red-500)', borderColor: 'var(--red-200)' }} onClick={handleDelete}>삭제</button>
            <button type="button" className="btn-secondary" style={{ flex: 1 }} onClick={onClose}>취소</button>
            <button type="submit" className="btn-primary" style={{ flex: 2 }}>저장</button>
          </div>
        </form>
      </div>
    </div>
  );
}
