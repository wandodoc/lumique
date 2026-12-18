import { useEffect, useMemo, useState } from 'react';
import { useApp } from '../context/AppContext';
import { firebaseStorage } from '../utils/firebaseStorage';
import { isRefundTx, normalizeCategory } from '../utils/calculations';
import { INCOME_CATEGORIES, EXPENSE_CATEGORIES } from '../data/constants';
import './Pages.css';

// 연간 예산: 연도별로 별도 문서(club_ledger/budget_<연도>)에 저장한다. 입출금 장부는 읽기만 하고 바꾸지 않는다.
// 예산은 "계정과목 + 세부 항목" 단위로 적고, 실제 집행액은 장부의 계정과목(분류) 단위로 비교한다.
const won = (n) => `${Math.round(Number(n) || 0).toLocaleString()}원`;
const toNumber = (v) => { const n = Number(String(v ?? '').replace(/[^0-9]/g, '')); return Number.isFinite(n) ? n : 0; };
const formatInput = (v) => { const digits = String(v ?? '').replace(/[^0-9]/g, ''); return digits ? Number(digits).toLocaleString() : ''; };
const newId = () => `bl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const todayText = () => new Date().toISOString().slice(0, 10);
const line = (category, item, amount = 0, note = '') => ({ id: newId(), category, item, amount, note });

// 2027년 초안 (2026-12-18 기준으로 받은 틀). 저장 전까지는 화면에만 채워져 있다.
const DRAFT_2027 = () => ({
  asOf: '2026-12-18',
  openingBalance: 2414619,
  openingNote: '실제 잔액 2,716,619원 − 1월 MT 파티룸 대여비 302,000원(부원 선결제분, 통장에서 지급 예정)',
  income: [
    line('회비수익', '정기 회비', 3600000, '12개월 × 부원 30명 × 10,000원'),
    line('사업수익', '공연 수익', 1000000, '공연 2회 × 회당 관객 100명 × 5,000원'),
    line('기타수익', '금융 이자', 1600, ''),
  ],
  expense: [
    line('임차료', '댄스 연습', 0, ''),
    line('임차료', '보컬/세션 연습', 0, ''),
    line('임차료', '공연장 대관', 200000, ''),
    line('외주비', '스태프 사례비', 100000, ''),
    line('복리후생비', '연습/리허설 식대', 200000, '전년도 기준 적용'),
    line('복리후생비', 'MT 지원', 600000, '연 2회 × 300,000원'),
    line('복리후생비', '뒤풀이/회식 지원', 0, ''),
    line('비품', '무대 장비', 200000, '전년도 30만 원 지출'),
    line('소모품비', '홍보물 제작', 200000, '전년도 기준 적용'),
    line('소모품비', 'MC 의상, 기타 소모품 등', 150000, '전년도 기준 적용'),
  ],
});
const emptyBudget = () => ({ asOf: todayText(), openingBalance: 0, openingNote: '', income: [], expense: [] });
const normalizeBudget = (data) => ({
  asOf: String(data?.asOf || ''),
  openingBalance: Number(data?.openingBalance) || 0,
  openingNote: String(data?.openingNote || ''),
  income: (Array.isArray(data?.income) ? data.income : []).map(l => ({ id: l.id || newId(), category: String(l.category || ''), item: String(l.item || ''), amount: Number(l.amount) || 0, note: String(l.note || '') })),
  expense: (Array.isArray(data?.expense) ? data.expense : []).map(l => ({ id: l.id || newId(), category: String(l.category || ''), item: String(l.item || ''), amount: Number(l.amount) || 0, note: String(l.note || '') })),
});
// 비고에 적은 산식에서 숫자와 연산 기호만 뽑아 계산한다. 예) "공연 2회 × 회당 관객 100명 × 5,000원" → 1,000,000
// 숫자가 2개 이상이고 그 사이가 모두 연산 기호로 이어져 있을 때만 결과를 낸다(아니면 null).
const UNIT = { '억': 100000000, '만': 10000, '천': 1000 };
const OPS = { '×': '*', 'x': '*', 'X': '*', '*': '*', '＊': '*', '÷': '/', '/': '/', '+': '+', '＋': '+', '-': '-', '−': '-', '–': '-' };
const evaluateNote = (text) => {
  // 숫자가 없는 괄호는 설명(예: "2회(공연)")이므로 계산에서 뺀다. 숫자가 든 괄호만 묶음으로 계산한다.
  const src = String(text || '').replace(/[（]/g, '(').replace(/[）]/g, ')').replace(/\([^()\d]*\)/g, ' ');
  const tokens = [];
  const re = /(\d[\d,]*(?:\.\d+)?)\s*(억|만|천)?|([×xX*＊÷/+＋\-−–()])/g;
  let m;
  while ((m = re.exec(src))) {
    if (m[1] !== undefined) tokens.push({ num: Number(m[1].replace(/,/g, '')) * (UNIT[m[2]] || 1) });
    else if (m[3] === '(' || m[3] === ')') tokens.push({ paren: m[3] });
    else tokens.push({ op: OPS[m[3]] });
  }
  // 숫자 사이에 있지 않은 기호(문장 속 하이픈, 단어 속 x 등)는 버린다.
  const cleaned = [];
  tokens.forEach((tk, i) => {
    if (!tk.op) { cleaned.push(tk); return; }
    const prev = cleaned[cleaned.length - 1];
    const next = tokens.slice(i + 1).find(n => !n.op);
    if (prev && (prev.num !== undefined || prev.paren === ')') && next && (next.num !== undefined || next.paren === '(')) {
      cleaned.push(tk);
    }
  });
  // 연산 기호가 연달아 나오면 마지막 것만 쓴다.
  const seq = cleaned.filter((tk, i) => !(tk.op && cleaned[i + 1]?.op));
  const numbers = seq.filter(tk => tk.num !== undefined).length;
  if (numbers < 2 || !seq.some(tk => tk.op)) return null;
  // 숫자가 기호 없이 이어지면(산식이 아닌 문장) 계산하지 않는다.
  for (let i = 1; i < seq.length; i += 1) {
    const a = seq[i - 1]; const b = seq[i];
    const aValue = a.num !== undefined || a.paren === ')';
    const bValue = b.num !== undefined || b.paren === '(';
    if (aValue && bValue) return null;
  }
  // 사칙연산(곱셈·나눗셈 우선, 괄호 지원)
  const out = []; const stack = [];
  const prec = { '+': 1, '-': 1, '*': 2, '/': 2 };
  for (const tk of seq) {
    if (tk.num !== undefined) out.push(tk.num);
    else if (tk.op) { while (stack.length && stack[stack.length - 1] !== '(' && prec[stack[stack.length - 1]] >= prec[tk.op]) out.push(stack.pop()); stack.push(tk.op); }
    else if (tk.paren === '(') stack.push('(');
    else { while (stack.length && stack[stack.length - 1] !== '(') out.push(stack.pop()); if (!stack.length) return null; stack.pop(); }
  }
  while (stack.length) { const op = stack.pop(); if (op === '(') return null; out.push(op); }
  const st = [];
  for (const tk of out) {
    if (typeof tk === 'number') { st.push(tk); continue; }
    const b = st.pop(); const a = st.pop();
    if (a === undefined || b === undefined) return null;
    st.push(tk === '+' ? a + b : tk === '-' ? a - b : tk === '*' ? a * b : (b === 0 ? NaN : a / b));
  }
  const result = st.length === 1 ? st[0] : NaN;
  return Number.isFinite(result) && result >= 0 ? Math.round(result) : null;
};

// 항목은 항상 계정과목 순서(장부 분류 순서)로 묶어 보여 준다. 같은 계정과목 안에서는 사용자가 정한 순서를 유지한다.
const sortByCategory = (lines, order) => {
  const rank = (category) => { const i = order.indexOf(category); return i < 0 ? order.length : i; };
  return lines.map((l, index) => ({ l, index })).sort((a, b) => (rank(a.l.category) - rank(b.l.category)) || (a.index - b.index)).map(x => x.l);
};
const sortBudget = (budget) => ({ ...budget, income: sortByCategory(budget.income, INCOME_CATEGORIES), expense: sortByCategory(budget.expense, EXPENSE_CATEGORIES) });
const sumOf = (lines) => lines.reduce((sum, l) => sum + (Number(l.amount) || 0), 0);

const cellInput = { width: '100%', boxSizing: 'border-box', padding: '7px 8px', borderRadius: 8, border: '1px solid #e2e8f0', fontSize: 13, background: '#fff', minWidth: 0 };
const smallButton = { padding: '6px 12px', borderRadius: 8, border: '1px solid #cbd5e1', background: '#fff', color: '#334155', fontSize: 12, fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap' };
const sectionTitle = { margin: 0, fontSize: 16, fontWeight: 800, color: '#0f172a' };

export default function BudgetPage() {
  const { state } = useApp();
  const { transactions } = state;
  const now = new Date();
  // 예산은 보통 다음 해 것을 미리 짜므로, 11~12월에는 다음 해를 먼저 연다.
  const [year, setYear] = useState(() => now.getFullYear() + (now.getMonth() >= 10 ? 1 : 0));
  const [budget, setBudget] = useState(emptyBudget);
  const [status, setStatus] = useState('loading'); // loading | ready | error
  const [savedJson, setSavedJson] = useState(''); // 서버에 저장된 상태(변경 여부 비교용). 빈 문자열 = 아직 저장된 적 없음
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    let cancelled = false;
    setStatus('loading');
    setMessage('');
    firebaseStorage.loadBudget(year).then(data => {
      if (cancelled) return;
      if (data === undefined) { setStatus('error'); return; }
      if (data) {
        const loaded = sortBudget(normalizeBudget(data));
        setBudget(loaded);
        setSavedJson(JSON.stringify(loaded));
      } else {
        setBudget(sortBudget(year === 2027 ? DRAFT_2027() : emptyBudget()));
        setSavedJson('');
      }
      setStatus('ready');
    });
    return () => { cancelled = true; };
  }, [year]);

  const dirty = status === 'ready' && JSON.stringify(budget) !== savedJson;
  useEffect(() => {
    if (!dirty) return undefined;
    const warn = (event) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const changeYear = (next) => {
    if (dirty && !window.confirm('저장하지 않은 변경이 있습니다. 저장하지 않고 다른 연도로 이동할까요?')) return;
    setYear(next);
  };
  const save = async () => {
    if (saving) return;
    setSaving(true);
    setMessage('');
    const clean = normalizeBudget(budget);
    const ok = await firebaseStorage.saveBudget(year, clean);
    setSaving(false);
    if (!ok) { setMessage('저장에 실패했습니다. 네트워크를 확인하고 다시 시도해 주세요.'); return; }
    setBudget(clean);
    setSavedJson(JSON.stringify(clean));
    setMessage('저장했습니다.');
  };
  const copyPreviousYear = async () => {
    if ((budget.income.length || budget.expense.length) && !window.confirm(`${year - 1}년 예산 항목으로 지금 화면의 항목을 바꿀까요? (저장 전까지는 서버에 반영되지 않습니다)`)) return;
    const previous = await firebaseStorage.loadBudget(year - 1);
    if (previous === undefined) { setMessage('전년도 예산을 불러오지 못했습니다. 네트워크를 확인해 주세요.'); return; }
    if (!previous) { setMessage(`${year - 1}년에 저장된 예산이 없습니다.`); return; }
    const base = normalizeBudget(previous);
    setBudget(prev => sortBudget({ ...prev, income: base.income.map(l => ({ ...l, id: newId() })), expense: base.expense.map(l => ({ ...l, id: newId() })) }));
    setMessage(`${year - 1}년 예산 항목을 가져왔습니다. 금액을 고친 뒤 저장해 주세요.`);
  };

  const orderOf = (side) => (side === 'income' ? INCOME_CATEGORIES : EXPENSE_CATEGORIES);
  // 계정과목을 바꾸면 그 계정과목 묶음의 맨 아래로 옮겨진다.
  const updateLine = (side, id, patch) => setBudget(prev => {
    const next = prev[side].map(l => (l.id === id ? { ...l, ...patch } : l));
    return { ...prev, [side]: patch.category !== undefined ? sortByCategory(next, orderOf(side)) : next };
  });
  // 새 항목은 맨 아래 항목과 같은 계정과목으로 시작해 목록 끝에 붙는다 (계정과목을 고르면 해당 묶음으로 이동).
  const addLine = (side) => setBudget(prev => {
    const last = prev[side][prev[side].length - 1];
    const next = [...prev[side], line(last?.category || orderOf(side)[0], '', 0, '')];
    return { ...prev, [side]: sortByCategory(next, orderOf(side)) };
  });
  const removeLine = (side, id) => setBudget(prev => ({ ...prev, [side]: prev[side].filter(l => l.id !== id) }));
  // 화살표는 같은 계정과목 안에서만 순서를 바꾼다.
  const canMove = (side, index, dir) => {
    const list = budget[side];
    const target = index + dir;
    return target >= 0 && target < list.length && list[target].category === list[index].category;
  };
  const moveLine = (side, index, dir) => setBudget(prev => {
    const list = [...prev[side]];
    const target = index + dir;
    if (target < 0 || target >= list.length || list[target].category !== list[index].category) return prev;
    [list[index], list[target]] = [list[target], list[index]];
    return { ...prev, [side]: list };
  });

  const incomeTotal = sumOf(budget.income);
  const expenseTotal = sumOf(budget.expense);
  const closing = (Number(budget.openingBalance) || 0) + incomeTotal - expenseTotal;

  // ── 장부 기준 실제 금액 (선택한 연도) ──
  const actual = useMemo(() => {
    const txMap = Object.fromEntries(transactions.map(t => [t.id, t]));
    const income = {};
    const expense = {};
    const monthly = Array.from({ length: 12 }, () => ({ income: 0, expense: 0 }));
    const add = (bucket, category, amount) => { bucket[category] = (bucket[category] || 0) + amount; };
    transactions.forEach(tx => {
      if (!String(tx.datetime || '').startsWith(String(year))) return;
      const month = Number(String(tx.datetime).slice(5, 7)) - 1;
      const refund = isRefundTx(tx, txMap);
      // 상계(반환) 거래는 반대쪽 금액을 깎는다: 입금 반환 → 지출 감소, 출금 회수 → 수입 감소.
      const side = tx.type === 'income' ? (refund ? 'expense' : 'income') : (refund ? 'income' : 'expense');
      const sign = refund ? -1 : 1;
      const parts = [];
      const splits = Array.isArray(tx.splitItems) ? tx.splitItems : [];
      let rest = Number(tx.amount) || 0;
      splits.forEach(item => { const amount = Number(item.amount) || 0; if (amount) { parts.push([normalizeCategory(item.category, tx.type), amount]); rest -= amount; } });
      if (rest > 0) parts.push([normalizeCategory(tx.category, tx.type), rest]);
      parts.forEach(([category, amount]) => {
        add(side === 'income' ? income : expense, category, sign * amount);
        if (month >= 0 && month < 12) monthly[month][side] += sign * amount;
      });
    });
    return { income, expense, monthly, incomeTotal: Object.values(income).reduce((s, v) => s + v, 0), expenseTotal: Object.values(expense).reduce((s, v) => s + v, 0) };
  }, [transactions, year]);

  const byCategory = (lines, actualMap, order) => {
    const budgetMap = {};
    lines.forEach(l => { budgetMap[l.category] = (budgetMap[l.category] || 0) + (Number(l.amount) || 0); });
    const names = [...new Set([...order, ...Object.keys(budgetMap), ...Object.keys(actualMap)])].filter(name => (budgetMap[name] || 0) !== 0 || (actualMap[name] || 0) !== 0);
    return names.map(name => ({ name, budget: budgetMap[name] || 0, actual: actualMap[name] || 0 }));
  };
  const incomeRows = byCategory(budget.income, actual.income, INCOME_CATEGORIES);
  const expenseRows = byCategory(budget.expense, actual.expense, EXPENSE_CATEGORIES);

  const renderLines = (side, title, categories, total) => (
    <section className="card card-pad" style={{ display: 'grid', gap: 10 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <h3 style={sectionTitle}>{title}</h3>
        <button type="button" onClick={() => addLine(side)} style={smallButton}>+ 항목 추가</button>
      </div>
      <div className="budget-lines">
        <div className="budget-line budget-line-head">
          <span>계정과목</span><span>세부 항목</span><span style={{ textAlign: 'center' }}>예산</span><span style={{ paddingLeft: 8 }}>비고 <span style={{ fontWeight: 600, color: '#94a3b8' }}>· 산식을 적으면 자동 계산 (예: 2회 × 100명 × 5,000원)</span></span><span />
        </div>
        {budget[side].length === 0 && <div style={{ padding: '18px 0', textAlign: 'center', color: '#94a3b8', fontSize: 13 }}>항목이 없습니다. '+ 항목 추가'로 시작하세요.</div>}
        {budget[side].map((l, index) => (
          <div key={l.id} className="budget-line">
            <select value={l.category} onChange={e => updateLine(side, l.id, { category: e.target.value })} aria-label="계정과목" style={cellInput}>
              {!categories.includes(l.category) && <option value={l.category}>{l.category || '선택'}</option>}
              {categories.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
            <input type="text" value={l.item} onChange={e => updateLine(side, l.id, { item: e.target.value })} placeholder="세부 항목" aria-label="세부 항목" style={cellInput} />
            <input type="text" inputMode="numeric" value={formatInput(l.amount)} onChange={e => updateLine(side, l.id, { amount: toNumber(e.target.value) })} placeholder="미정" aria-label="예산 금액" style={{ ...cellInput, textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontWeight: 700 }} />
            <div style={{ minWidth: 0, display: 'grid', gap: 3 }}>
              <input type="text" value={l.note} onChange={e => updateLine(side, l.id, { note: e.target.value })} aria-label="비고" style={cellInput} />
              {(() => {
                // 비고에 산식을 적으면 계산 결과를 보여 주고, 눌러서 예산 칸에 넣을 수 있다.
                const computed = evaluateNote(l.note);
                // 예산과 같으면 아무것도 띄우지 않고, 다를 때만 알림과 적용 버튼을 보여 준다.
                if (computed === null || computed === (Number(l.amount) || 0)) return null;
                return (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11, fontWeight: 700, color: '#b45309', fontVariantNumeric: 'tabular-nums' }}>
                    계산 결과 {won(computed)} · 예산과 다름
                    <button type="button" onClick={() => updateLine(side, l.id, { amount: computed })} title="계산 결과를 예산 칸에 넣습니다"
                      style={{ padding: '2px 8px', borderRadius: 6, border: '1px solid #fcd34d', background: '#fffbeb', color: '#92400e', fontSize: 11, fontWeight: 800, cursor: 'pointer' }}>적용</button>
                  </span>
                );
              })()}
            </div>
            <span style={{ display: 'inline-flex', gap: 2, justifyContent: 'flex-end' }}>
              <button type="button" aria-label="위로" title="같은 계정과목 안에서 위로" disabled={!canMove(side, index, -1)} onClick={() => moveLine(side, index, -1)} style={{ ...smallButton, padding: '4px 6px', opacity: canMove(side, index, -1) ? 1 : 0.35 }}>↑</button>
              <button type="button" aria-label="아래로" title="같은 계정과목 안에서 아래로" disabled={!canMove(side, index, 1)} onClick={() => moveLine(side, index, 1)} style={{ ...smallButton, padding: '4px 6px', opacity: canMove(side, index, 1) ? 1 : 0.35 }}>↓</button>
              <button type="button" aria-label="항목 삭제" onClick={() => removeLine(side, l.id)} style={{ ...smallButton, padding: '4px 7px', color: '#dc2626', borderColor: '#fca5a5' }}>✕</button>
            </span>
          </div>
        ))}
        <div className="budget-line budget-line-total">
          <span>합계</span><span /><span style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{won(total)}</span><span /><span />
        </div>
      </div>
    </section>
  );

  const renderCompare = (title, rows, budgetTotal, actualTotal, isIncome) => (
    <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column' }}>
      <h4 style={{ margin: '0 0 6px', fontSize: 13, fontWeight: 800, color: '#334155' }}>{title}</h4>
      {/* 수입·지출 표의 줄 수가 달라도 합계 줄은 같은 높이(맨 아래)에 오도록 한다 */}
      <div className="budget-compare" style={{ flex: 1, display: 'flex', flexDirection: 'column' }}>
        <div className="budget-compare-row budget-line-head"><span>계정과목</span><span style={{ textAlign: 'right' }}>예산</span><span style={{ textAlign: 'right' }}>실제</span><span style={{ textAlign: 'right' }}>{isIncome ? '달성률' : '집행률'}</span></div>
        {rows.length === 0 && <div style={{ padding: '14px 0', textAlign: 'center', color: '#94a3b8', fontSize: 12 }}>표시할 내용이 없습니다.</div>}
        {[...rows, { name: '합계', budget: budgetTotal, actual: actualTotal, total: true }].map(row => {
          const rate = row.budget > 0 ? Math.round((row.actual / row.budget) * 100) : null;
          const over = !isIncome && row.budget > 0 && row.actual > row.budget;
          return (
            <div key={row.name} className="budget-compare-row" style={row.total ? { fontWeight: 800, borderTop: '2px solid #0f172a', marginTop: 'auto' } : undefined}>
              <span>{row.name}</span>
              <span style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{won(row.budget)}</span>
              <span style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: over ? '#dc2626' : undefined }}>{won(row.actual)}</span>
              <span style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: over ? '#dc2626' : '#475569' }}>{rate === null ? (row.actual ? '예산 없음' : '-') : `${rate}%`}</span>
            </div>
          );
        })}
      </div>
    </div>
  );

  const summaryCard = (label, value, color = '#0f172a', hint = '') => (
    <div className="card card-pad" style={{ display: 'grid', gap: 4 }}>
      <span style={{ fontSize: 12, fontWeight: 700, color: '#64748b' }}>{label}</span>
      <strong style={{ fontSize: 20, fontWeight: 900, color, fontVariantNumeric: 'tabular-nums' }}>{value}</strong>
      {hint && <span style={{ fontSize: 11, color: '#94a3b8' }}>{hint}</span>}
    </div>
  );

  return (
    <div className="fade-in" style={{ display: 'grid', gap: 16 }}>
      <style>{`
        .budget-summary { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
        .budget-lines, .budget-compare { display: grid; }
        .budget-line { display: grid; grid-template-columns: 120px minmax(0, 1.2fr) 130px minmax(0, 1.6fr) 96px; gap: 8px; align-items: start; padding: 6px 0; border-top: 1px solid #f1f5f9; }
        .budget-line-head { font-size: 12px; font-weight: 800; color: #64748b; border-top: none; }
        .budget-line-total { font-size: 14px; font-weight: 800; color: #0f172a; border-top: 2px solid #0f172a; padding-top: 10px; }
        .budget-compare-row { display: grid; grid-template-columns: minmax(0, 1fr) 110px 110px 70px; gap: 8px; padding: 7px 0; border-top: 1px solid #f1f5f9; font-size: 13px; }
        .budget-two { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; }
        .budget-months { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 8px; }
        @media (max-width: 900px) {
          .budget-summary { grid-template-columns: repeat(2, minmax(0, 1fr)); }
          .budget-two { grid-template-columns: 1fr; }
          .budget-months { grid-template-columns: repeat(3, minmax(0, 1fr)); }
        }
        @media (max-width: 700px) {
          .budget-line-head { display: none; }
          .budget-line { grid-template-columns: 1fr 1fr; grid-template-areas: "cat amount" "item item" "note note" "tools tools"; padding: 10px 0; }
          .budget-line > :nth-child(1) { grid-area: cat; } .budget-line > :nth-child(2) { grid-area: item; }
          .budget-line > :nth-child(3) { grid-area: amount; } .budget-line > :nth-child(4) { grid-area: note; } .budget-line > :nth-child(5) { grid-area: tools; }
          .budget-line-total { grid-template-areas: "cat amount"; }
          .budget-line-total > :nth-child(2), .budget-line-total > :nth-child(4), .budget-line-total > :nth-child(5) { display: none; }
          .budget-compare-row { grid-template-columns: minmax(0, 1fr) 92px 92px 52px; font-size: 12px; }
        }
      `}</style>

      <div className="card card-pad" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <button type="button" aria-label="이전 연도" onClick={() => changeYear(year - 1)} style={smallButton}>◀</button>
          <h2 style={{ margin: 0, fontSize: 20, fontWeight: 900, color: '#0f172a' }}>{year}년 연간 예산</h2>
          <button type="button" aria-label="다음 연도" onClick={() => changeYear(year + 1)} style={smallButton}>▶</button>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: '#64748b', fontWeight: 700 }}>
            기준일 <input type="date" value={budget.asOf} onChange={e => setBudget(prev => ({ ...prev, asOf: e.target.value }))} style={{ ...cellInput, width: 150 }} />
          </label>
          <button type="button" onClick={copyPreviousYear} disabled={status !== 'ready'} style={smallButton}>전년도 항목 가져오기</button>
          <button type="button" onClick={save} disabled={!dirty || saving} style={{ ...smallButton, background: '#111827', color: '#fff', border: 'none', padding: '8px 16px', opacity: !dirty || saving ? 0.5 : 1 }}>{saving ? '저장 중…' : '저장'}</button>
        </div>
      </div>

      {status === 'loading' && (
        <div className="page-loading">불러오는 중…<div className="loading-hint" style={{ marginTop: 8 }}>로딩이 오래 걸리면 새로고침해 주세요.</div></div>
      )}
      {status === 'error' && <div className="card card-pad" style={{ color: '#b91c1c', fontWeight: 700 }}>예산을 불러오지 못했습니다. 네트워크를 확인하고 새로고침해 주세요. (불러오지 못한 상태에서는 저장할 수 없습니다)</div>}

      {status === 'ready' && (<>
        {(message || dirty || !savedJson) && (
          <div style={{ fontSize: 13, fontWeight: 700, color: message.includes('실패') || message.includes('못했') ? '#b91c1c' : '#92400e', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 10, padding: '8px 12px' }}>
            {message || (!savedJson ? `${year}년 예산은 아직 저장된 적이 없습니다.${year === 2027 ? ' 받은 초안을 채워 두었으니 확인 후 저장해 주세요.' : ''}` : '저장하지 않은 변경이 있습니다.')}
          </div>
        )}

        <div className="budget-summary">
          {summaryCard('기초 잔액(예상)', won(budget.openingBalance))}
          {summaryCard('예상 수입', won(incomeTotal), '#047857')}
          {summaryCard('예상 지출', won(expenseTotal), '#dc2626')}
          {summaryCard('예상 연말 잔액', won(closing), closing >= 0 ? '#1d4ed8' : '#dc2626', '기초 잔액 + 수입 − 지출')}
        </div>

        <section className="card card-pad" style={{ display: 'grid', gap: 8 }}>
          <h3 style={sectionTitle}>기초 잔액(예상)</h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(140px, 200px) minmax(0, 1fr)', gap: 8 }}>
            <input type="text" inputMode="numeric" value={formatInput(budget.openingBalance)} onChange={e => setBudget(prev => ({ ...prev, openingBalance: toNumber(e.target.value) }))} placeholder="금액" aria-label="기초 잔액" style={{ ...cellInput, textAlign: 'right', fontWeight: 800, fontVariantNumeric: 'tabular-nums' }} />
            <input type="text" value={budget.openingNote} onChange={e => setBudget(prev => ({ ...prev, openingNote: e.target.value }))} placeholder="산출 근거 (예: 실제 잔액 − 지급 예정 금액)" aria-label="기초 잔액 메모" style={cellInput} />
          </div>
        </section>

        {renderLines('income', '수입 예산', INCOME_CATEGORIES, incomeTotal)}
        {renderLines('expense', '지출 예산', EXPENSE_CATEGORIES, expenseTotal)}

        <section className="card card-pad" style={{ display: 'grid', gap: 12 }}>
          <div>
            <h3 style={sectionTitle}>예산 대비 실제 ({year}년 입출금 내역 기준)</h3>
            <p style={{ margin: '4px 0 0', fontSize: 12, color: '#64748b' }}>실제 금액은 입출금 내역의 분류(계정과목)별 합계입니다. 세부 항목 단위로는 장부에 구분이 없어 계정과목 단위로 비교합니다.</p>
          </div>
          <div className="budget-two">
            {renderCompare('수입', incomeRows, incomeTotal, actual.incomeTotal, true)}
            {renderCompare('지출', expenseRows, expenseTotal, actual.expenseTotal, false)}
          </div>
        </section>

        <section className="card card-pad" style={{ display: 'grid', gap: 10 }}>
          <div>
            <h3 style={sectionTitle}>월별 실제 ({year}년)</h3>
            <p style={{ margin: '4px 0 0', fontSize: 12, color: '#64748b' }}>월 평균 예산: 수입 {won(incomeTotal / 12)} · 지출 {won(expenseTotal / 12)} (연간 예산 ÷ 12)</p>
          </div>
          <div className="budget-months">
            {actual.monthly.map((m, index) => (
              <div key={index} style={{ border: '1px solid #e2e8f0', borderRadius: 10, padding: '8px 10px', display: 'grid', gap: 2, fontSize: 12 }}>
                <strong style={{ fontSize: 13, color: '#0f172a' }}>{index + 1}월</strong>
                <span style={{ color: '#047857', fontVariantNumeric: 'tabular-nums' }}>수입 {won(m.income)}</span>
                <span style={{ color: expenseTotal > 0 && m.expense > expenseTotal / 12 ? '#dc2626' : '#475569', fontVariantNumeric: 'tabular-nums' }}>지출 {won(m.expense)}</span>
              </div>
            ))}
          </div>
        </section>
      </>)}
    </div>
  );
}
