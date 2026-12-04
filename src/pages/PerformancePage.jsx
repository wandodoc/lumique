import { useAuth } from '../context/AuthContext';
import { useApp } from '../context/AppContext';
import { useEffect, useMemo, useState } from 'react';
import { DndContext, closestCenter, PointerSensor, KeyboardSensor, useSensor, useSensors } from '@dnd-kit/core';
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { getPublicFormId } from '../utils/performances';
import './PageStyles.css';

const SUPPORT_ACCOUNT = '토스뱅크 1001-7629-3105 강맥';
const PRICE = 5000;
// 모든 공연 데이터가 하나의 Firestore 문서(1MiB 제한)에 저장되고, 회원/거래내역 등
// 비-이미지 데이터만 이미 수백 KB를 차지하고 있어 사진에 쓸 수 있는 여유 공간이 크지 않다.
// 사진 1장당 base64 길이가 PER_IMAGE_BUDGET을 넘지 않도록 해상도/품질을 단계적으로 낮춰가며 압축한다.
const PER_IMAGE_BUDGET = 70 * 1024; // base64 문자 수 기준 (사진 여러 장을 올려도 문서 용량 한도를 넘지 않도록)
const COMPRESSION_STAGES = [
  [1200, 0.6],
  [1200, 0.45],
  [1000, 0.4],
  [800, 0.4],
  [600, 0.35],
  [480, 0.3],
];
const compressImage = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = (e) => {
    const img = new Image();
    img.onload = () => {
      const render = (maxDim, quality) => {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          if (width > height) { height = Math.round(height * maxDim / width); width = maxDim; }
          else { width = Math.round(width * maxDim / height); height = maxDim; }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d').drawImage(img, 0, 0, width, height);
        return canvas.toDataURL('image/jpeg', quality);
      };
      let result = render(COMPRESSION_STAGES[0][0], COMPRESSION_STAGES[0][1]);
      for (let i = 1; i < COMPRESSION_STAGES.length && result.length > PER_IMAGE_BUDGET; i++) {
        result = render(COMPRESSION_STAGES[i][0], COMPRESSION_STAGES[i][1]);
      }
      resolve(result);
    };
    img.onerror = () => reject(new Error('이미지를 불러올 수 없습니다.'));
    img.src = e.target.result;
  };
  reader.onerror = () => reject(new Error('파일을 읽을 수 없습니다.'));
  reader.readAsDataURL(file);
});
const OPEN = '진행중';
const CLOSED = '종료';
const TYPES = ['text', 'input_text', 'input_textarea', 'input_radio', 'input_checkbox', 'input_number', 'fixed_name', 'fixed_phone', 'fixed_qty', 'fixed_afterparty', 'fixed_comment'];

const blankShow = {
  title: '',
  date: '',
  time: '19:00',
  location: '',
  price: PRICE,
  pricingMode: 'fixed',
  priceTiers: [],
  description: '',
  status: OPEN,
  afterPartyLimit: null,
  imageUrls: [],
  customSections: [],
  supportAccount: SUPPORT_ACCOUNT
};

const id = (p) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const LOAD_FAILED_MSG = '서버에서 공연 목록을 불러오지 못해 저장할 수 없습니다. 네트워크를 확인하고 새로고침한 뒤 다시 시도해 주세요.';
const SAVE_FAILED_MSG = '서버 저장에 실패해 변경이 반영되지 않았습니다. 네트워크를 확인한 뒤 다시 시도해 주세요.';
const PERMANENT_DELETE_ENABLED = false;

import { firebaseStorage } from '../utils/firebaseStorage';
import { countSoldByTier, cleanPriceTier } from '../utils/pricing';
import { filterOrdersForShow } from '../utils/performances';


const score = (d, t = '19:00') => {
  const n = new Date(`${d}T${t}`);
  return Number.isNaN(n.getTime()) ? 0 : n.getTime();
};

const fmtDT = (d, t = '19:00') => {
  if (!d) return '-';
  const x = new Date(d);
  if (Number.isNaN(x.getTime())) return `${d} ${t}`.trim();
  const w = ['일', '월', '화', '수', '목', '금', '토'];
  const [y, m, day] = d.split('-');
  return `${y}.${Number(m)}.${Number(day)} (${w[x.getDay()]}) ${t}`;
};

const cleanSection = (s = {}) => {
  let type = s.type;
  if (s.id === '__fixed_name') type = 'fixed_name';
  if (s.id === '__fixed_phone') type = 'fixed_phone';
  if (s.id === '__fixed_qty') type = 'fixed_qty';
  if (s.id === '__fixed_afterparty') type = 'fixed_afterparty';
  if (s.id === '__fixed_comment') type = 'fixed_comment';

  return {
    id: String(s.id || '').trim() || id('sec'),
    type: TYPES.includes(type) ? type : 'text',
    title: String(s.title || '').trim(),
    content: String(s.content || '').trim(),
    options: Array.isArray(s.options) ? s.options.map(v => String(v || '').trim()).filter(Boolean) : [],
    min: Number.isFinite(Number(s.min)) ? Number(s.min) : 1,
    max: Number.isFinite(Number(s.max)) ? Number(s.max) : 10,
    required: Boolean(s.required),
    active: s.active !== false,
    // 고정 항목(성함/연락처/매수 등)은 항상 예매 팝업 안에서만 보인다.
    placement: !String(type || '').startsWith('fixed_') && s.placement === 'inline' ? 'inline' : 'popup'
  };
};

const cleanShow = (s) => {
  if (!s || typeof s !== 'object') return null;
  const title = String(s.title || '').trim(), date = String(s.date || '').trim(), location = String(s.location || '').trim();
  if (!title || !date || !location) return null;
  // 기존 단일 imageUrl 데이터를 imageUrls 배열로 마이그레이션.
  // imageUrl은 SNS 공유 카드(api/order.js, api/image.js)가 Firestore 원본 필드를 직접 읽으므로 대표 이미지로 계속 함께 저장한다.
  const imageUrls = Array.isArray(s.imageUrls) && s.imageUrls.length > 0
    ? s.imageUrls.map(u => String(u || '').trim()).filter(Boolean)
    : (String(s.imageUrl || '').trim() ? [String(s.imageUrl).trim()] : []);
  return {
    ...s,
    id: String(s.id || '').trim() || id('show'),
    title, date, time: String(s.time || '19:00').trim() || '19:00',
    location, price: Number(s.price) > 0 ? Number(s.price) : PRICE,
    pricingMode: s.pricingMode === 'tiered' ? 'tiered' : 'fixed',
    priceTiers: Array.isArray(s.priceTiers) ? s.priceTiers.map(cleanPriceTier) : [],
    description: String(s.description || '').trim(),
    status: s.status === CLOSED ? CLOSED : OPEN,
    // 뒤풀이 정원 (명). 비어 있으면 제한 없음.
    afterPartyLimit: Number(s.afterPartyLimit) > 0 ? Math.floor(Number(s.afterPartyLimit)) : null,
    imageUrls,
    imageUrl: imageUrls[0] || '',
    supportAccount: String(s.supportAccount || SUPPORT_ACCOUNT).trim() || SUPPORT_ACCOUNT,
    customSections: Array.isArray(s.customSections) ? s.customSections.map(cleanSection) : [],
    createdAt: String(s.createdAt || new Date().toISOString()),
    updatedAt: String(s.updatedAt || s.createdAt || new Date().toISOString())
  };
};

const normShows = (v) => {
  const seen = new Set();
  return (Array.isArray(v) ? v : [])
    .map(cleanShow)
    .filter(Boolean)
    .filter(s => {
      const k = s.id || `${s.title}|${s.date}|${s.time}|${s.location}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => score(b.createdAt) - score(a.createdAt) || score(b.date, b.time) - score(a.date, a.time));
};

const card = (title, children) => (
  <section className="card card-pad" style={{ display: 'flex', flexDirection: 'column', gap: 14, padding: 20, boxSizing: 'border-box', width: '100%' }}>
    <h4 style={{ margin: 0, fontSize: 16, fontWeight: 900, color: 'var(--slate-900)' }}>{title}</h4>
    {children}
  </section>
);

function DragHandle({ dragHandleProps }) {
  return (
    <button
      type="button"
      {...dragHandleProps}
      onClick={(e) => e.stopPropagation()}
      style={{ background: '#e2e8f0', border: 'none', borderRadius: 4, width: 28, height: 28, cursor: 'grab', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 16, color: 'var(--slate-500)', touchAction: 'none' }}
      title="드래그해서 순서 변경"
    >
      ⠿
    </button>
  );
}

function SortableSectionItem({ section, onChange, onRemove }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: section.id });
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
    zIndex: isDragging ? 1 : 'auto',
  };
  return (
    <div ref={setNodeRef} style={style}>
      <SectionEditor section={section} onChange={onChange} onRemove={onRemove} dragHandleProps={{ ...attributes, ...listeners }} />
    </div>
  );
}

function SectionEditor({ section, onChange, onRemove, dragHandleProps }) {
  const [isEditing, setIsEditing] = useState(!section.title);
  const isFixed = section.type?.startsWith('fixed_');
  const isActive = section.active !== false;

  if (!isEditing) {
    return (
      <div
        onClick={() => setIsEditing(true)}
        style={{ border: '1px solid var(--slate-200)', borderRadius: 8, padding: 16, background: isActive ? '#fafafa' : '#f1f5f9', cursor: 'pointer', transition: 'border-color 0.2s', display: 'flex', flexDirection: 'column', gap: 8, opacity: isActive ? 1 : 0.6 }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <DragHandle dragHandleProps={dragHandleProps} />
            <span style={{ fontSize: 13, fontWeight: 700, color: isFixed ? 'var(--blue-600)' : 'var(--indigo-600)' }}>
              {isFixed ? (section.type === 'fixed_qty' ? '고정 예매 항목 (수량 질문)' : section.type === 'fixed_afterparty' ? '고정 예매 항목 (체크박스)' : section.type === 'fixed_comment' ? '고정 예매 항목 (장문형)' : '고정 예매 항목 (단답형)') : section.type === 'text' ? '안내 텍스트' : section.type === 'input_radio' || section.type === 'input_checkbox' ? '객관식 질문' : '주관식 질문'}
              {section.required && isActive && <span style={{ color: 'var(--red-500)', marginLeft: 4 }}>*</span>}
              {!isActive && <span style={{ color: 'var(--slate-500)', marginLeft: 8 }}>(비활성화됨)</span>}
            </span>
          </div>
          <span style={{ fontSize: 12, color: 'var(--slate-400)' }}>클릭하여 수정</span>
        </div>
        <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--slate-900)' }}>
          {section.title || '(제목 없음)'}
        </div>
        {section.type === 'text' && <div style={{ fontSize: 13, color: 'var(--slate-500)', whiteSpace: 'pre-wrap' }}>{section.content || '(내용 없음)'}</div>}
      </div>
    );
  }

  return (
    <div style={{ border: `1px solid ${isFixed ? 'var(--blue-300)' : 'var(--indigo-300)'}`, borderRadius: 8, padding: 16, background: '#fff', display: 'flex', flexDirection: 'column', gap: 16, boxShadow: '0 4px 6px -1px rgba(0, 0, 0, 0.05)' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, alignItems: 'center' }}>
        <DragHandle dragHandleProps={dragHandleProps} />
        {isFixed ? (
          <div style={{ height: 40, flex: 1, background: '#f8fafc', border: '1px solid var(--slate-200)', borderRadius: 8, display: 'flex', alignItems: 'center', padding: '0 12px', fontSize: 14, fontWeight: 700, color: 'var(--slate-700)' }}>
            고정 항목: {section.title}
          </div>
        ) : (
          <select
            value={section.type}
            onChange={(e) => onChange(section.id, { type: e.target.value, options: e.target.value === 'text' ? [] : section.options })}
            className="search-input"
            style={{ height: 40, flex: 1, background: '#f8fafc', border: '1px solid var(--slate-200)', borderRadius: 8 }}
          >
            <option value="text">안내 텍스트</option>
            <option value="input_text">단답형 질문</option>
            <option value="input_textarea">장문형 질문</option>
            <option value="input_radio">단일 선택(라디오)</option>
            <option value="input_checkbox">복수 선택(체크박스)</option>
            <option value="input_number">수량(숫자) 질문</option>
          </select>
        )}
        {!isFixed && <button type="button" onClick={() => onRemove(section.id)} style={{ background: 'none', border: 'none', color: 'var(--red-500)', fontSize: 13, fontWeight: 700, cursor: 'pointer', padding: '8px 4px' }}>항목 삭제</button>}
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <label style={{ fontSize: 13, fontWeight: 700, color: '#374151', display: 'block', textAlign: 'left' }}>항목 제목 (질문)</label>
        <input
          value={section.title}
          onChange={(e) => onChange(section.id, { title: e.target.value })}
          placeholder="질문 내용을 입력하세요"
          className="search-input"
          style={{ background: '#fff', width: '100%', border: '1px solid var(--slate-200)', borderRadius: 8, padding: '10px 12px', boxSizing: 'border-box' }}
        />
      </div>

      {section.type === 'text' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <label style={{ fontSize: 13, fontWeight: 700, color: '#374151', display: 'block', textAlign: 'left' }}>안내 문구 상세</label>
          <textarea
            rows={3}
            value={section.content}
            onChange={(e) => onChange(section.id, { content: e.target.value })}
            placeholder="상세 안내 문구를 입력하세요"
            className="search-input"
            style={{ background: '#fff', minHeight: 90, width: '100%', border: '1px solid var(--slate-200)', borderRadius: 8, padding: '10px 12px', boxSizing: 'border-box', resize: 'vertical' }}
          />
        </div>
      ) : (
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 700, color: '#374151' }}>
          <input type="checkbox" checked={section.required} onChange={(e) => onChange(section.id, { required: e.target.checked })} style={{ width: 16, height: 16 }} />
          필수 입력 항목으로 설정
        </label>
      )}

      {!isFixed && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <label style={{ fontSize: 13, fontWeight: 700, color: '#374151', display: 'block', textAlign: 'left' }}>표시 위치</label>
          <select
            value={section.placement === 'inline' ? 'inline' : 'popup'}
            onChange={(e) => onChange(section.id, { placement: e.target.value })}
            className="search-input"
            style={{ background: '#fff', border: '1px solid var(--slate-200)', borderRadius: 8, padding: '10px 12px' }}
          >
            <option value="popup">예매하기 팝업 안에서 보이기 (기본)</option>
            <option value="inline">공연 상세 설명 아래에 바로 보이기</option>
          </select>
        </div>
      )}

      {isFixed && (
        <div style={{ borderTop: '1px solid var(--slate-100)', paddingTop: 16, marginTop: 4 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 700, color: '#374151' }}>
            <input type="checkbox" checked={isActive} onChange={(e) => onChange(section.id, { active: e.target.checked })} style={{ width: 16, height: 16 }} />
            이 항목 사용하기 (폼에 노출)
          </label>
        </div>
      )}

      <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 8 }}>
        <button type="button" onClick={() => setIsEditing(false)} className="btn-primary" style={{ padding: '8px 16px', borderRadius: 8, fontSize: 13, fontWeight: 700 }}>편집 완료</button>
      </div>
    </div>
  );
}

function ShowFormModal({ show, orders = [], onClose, onSave }) {
  const [form, setForm] = useState(blankShow);
  const [isSaving, setIsSaving] = useState(false);
  const soldByTier = useMemo(() => countSoldByTier(orders, show?.id, show?.priceTiers || []), [orders, show?.id, show?.priceTiers]);

  const ensureFixedFields = (sections = []) => {
    let s = [...sections];
    if (!s.some(x => x.type === 'fixed_name')) s.push({ id: '__fixed_name', type: 'fixed_name', title: '신청자 성함', required: true, active: true });
    if (!s.some(x => x.type === 'fixed_phone')) s.push({ id: '__fixed_phone', type: 'fixed_phone', title: '연락처', required: true, active: true });
    if (!s.some(x => x.type === 'fixed_qty')) s.push({ id: '__fixed_qty', type: 'fixed_qty', title: '신청 매수', required: true, active: true });
    if (!s.some(x => x.type === 'fixed_afterparty')) s.push({ id: '__fixed_afterparty', type: 'fixed_afterparty', title: '뒤풀이 참여 여부', required: false, active: true });
    if (!s.some(x => x.type === 'fixed_comment')) s.push({ id: '__fixed_comment', type: 'fixed_comment', title: '기타 남기실 말씀', content: '추가 문의사항이 있다면 적어주세요', required: false, active: true });
    return s;
  };

  useEffect(() => {
    if (!show) { 
      setForm({
        ...blankShow,
        customSections: ensureFixedFields([])
      }); 
      return; 
    }
    const loadedSections = Array.isArray(show.customSections) ? show.customSections.map(cleanSection) : [];
    setForm({
      title: show.title || '',
      date: show.date || '',
      time: show.time || '19:00',
      location: show.location || '',
      price: Number(show.price) > 0 ? Number(show.price) : PRICE,
      pricingMode: show.pricingMode === 'tiered' ? 'tiered' : 'fixed',
      priceTiers: Array.isArray(show.priceTiers) ? show.priceTiers.map(cleanPriceTier) : [],
      description: show.description || '',
      status: show.status === CLOSED ? CLOSED : OPEN,
      imageUrls: Array.isArray(show.imageUrls) && show.imageUrls.length > 0 ? show.imageUrls : (show.imageUrl ? [show.imageUrl] : []),
      customSections: ensureFixedFields(loadedSections),
      supportAccount: show.supportAccount || SUPPORT_ACCOUNT,
      afterPartyLimit: Number(show.afterPartyLimit) > 0 ? show.afterPartyLimit : ''
    });
  }, [show]);

  const update = (f, v) => setForm(p => ({ ...p, [f]: v }));
  const sec = (id, patch) => setForm(p => ({ ...p, customSections: p.customSections.map(s => s.id === id ? { ...s, ...patch } : s) }));
  const add = (type) => setForm(p => ({ ...p, customSections: [...p.customSections, cleanSection({ type })] }));
  const del = (id) => setForm(p => ({ ...p, customSections: p.customSections.filter(s => s.id !== id) }));

  const isFixedType = (s) => s.type?.startsWith('fixed_');
  const inlineItems = useMemo(() => form.customSections.filter(s => !isFixedType(s) && s.placement === 'inline'), [form.customSections]);
  const popupItems = useMemo(() => form.customSections.filter(s => isFixedType(s) || s.placement !== 'inline'), [form.customSections]);

  const reorderGroup = (groupItems, activeId, overId) => setForm(p => {
    const oldIndex = groupItems.findIndex(s => s.id === activeId);
    const newIndex = groupItems.findIndex(s => s.id === overId);
    if (oldIndex === -1 || newIndex === -1) return p;
    const reordered = arrayMove(groupItems, oldIndex, newIndex);
    const groupIdSet = new Set(groupItems.map(s => s.id));
    let i = 0;
    return { ...p, customSections: p.customSections.map(s => groupIdSet.has(s.id) ? reordered[i++] : s) };
  });
  const handleInlineDragEnd = ({ active, over }) => {
    if (!over || active.id === over.id) return;
    reorderGroup(inlineItems, active.id, over.id);
  };
  const handlePopupDragEnd = ({ active, over }) => {
    if (!over || active.id === over.id) return;
    reorderGroup(popupItems, active.id, over.id);
  };
  const dndSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  const togglePricingMode = (checked) => setForm(p => ({
    ...p,
    pricingMode: checked ? 'tiered' : 'fixed',
    priceTiers: checked && p.priceTiers.length === 0
      ? [
          { id: id('tier'), label: '얼리버드', price: p.price, until: '', quantityLimit: null },
          { id: id('tier'), label: '일반', price: p.price, until: '', quantityLimit: null },
        ]
      : p.priceTiers,
  }));
  const updateTier = (tierId, patch) => setForm(p => ({ ...p, priceTiers: p.priceTiers.map(t => t.id === tierId ? { ...t, ...patch } : t) }));
  const addTier = () => setForm(p => ({ ...p, priceTiers: [...p.priceTiers, { id: id('tier'), label: '', price: p.price, until: '', quantityLimit: null }] }));
  const removeTier = (tierId) => setForm(p => ({ ...p, priceTiers: p.priceTiers.filter(t => t.id !== tierId) }));
  const moveTier = (idx, dir) => setForm(p => {
    const copy = [...p.priceTiers];
    if (idx + dir < 0 || idx + dir >= copy.length) return p;
    [copy[idx], copy[idx + dir]] = [copy[idx + dir], copy[idx]];
    return { ...p, priceTiers: copy };
  });

  const handleImageUpload = (files) => {
    Array.from(files || [])
      .filter(file => file && file.type?.startsWith('image/'))
      .forEach(file => {
        compressImage(file)
          .then(dataUrl => setForm(p => ({ ...p, imageUrls: [...p.imageUrls, dataUrl] })))
          .catch(() => alert(`"${file.name}" 이미지를 처리하지 못했습니다.`));
      });
  };
  const removeImage = (idx) => setForm(p => ({ ...p, imageUrls: p.imageUrls.filter((_, i) => i !== idx) }));

  const handlePaste = (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files = [];
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.indexOf('image') !== -1) {
        const f = items[i].getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length) handleImageUpload(files);
  };

  const submit = async (e) => {
    e.preventDefault();
    const clean = cleanShow(form);
    if (!clean) return alert('공연명, 날짜, 장소는 반드시 입력해야 합니다.');

    setIsSaving(true);
    await onSave({ ...clean, id: show?.id || id('show'), createdAt: show?.createdAt || clean.createdAt, updatedAt: new Date().toISOString() });
    setIsSaving(false);
    onClose();
  };

  const inputStyle = { width: '100%', padding: '12px 14px', borderRadius: 8, border: '1px solid var(--slate-200)', fontSize: 14, boxSizing: 'border-box', background: '#fff' };
  const labelStyle = { display: 'block', textAlign: 'left', fontSize: 13, fontWeight: 700, color: 'var(--slate-700)' };

  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 80, background: 'rgba(15,23,42,.45)', display: 'flex', justifyContent: 'center', alignItems: 'center', padding: 16 }}>
      <div style={{ width: '100%', maxWidth: '640px', background: '#fff', borderRadius: 20, boxShadow: '0 20px 50px rgba(0,0,0,0.15)', display: 'flex', flexDirection: 'column', maxHeight: '90vh' }}>
        <div style={{ padding: '24px 24px 16px', borderBottom: '1px solid var(--slate-100)' }}>
          <h3 style={{ margin: 0, fontSize: 24, fontWeight: 800, color: 'var(--slate-900)' }}>공연 {show?.id ? '정보 수정' : '신규 등록'}</h3>
        </div>
        
        <div style={{ padding: 24, overflowY: 'auto', flex: 1 }} onPaste={handlePaste}>
          <form id="show-form" onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <label style={labelStyle}>공연명 *</label>
              <input value={form.title} onChange={e => update('title', e.target.value)} style={inputStyle} placeholder="공연 제목을 입력하세요" />
            </div>
            
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 16 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <label style={labelStyle}>날짜 *</label>
                <input type="date" value={form.date} onChange={e => update('date', e.target.value)} style={inputStyle} />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <label style={labelStyle}>시간</label>
                <input type="time" value={form.time} onChange={e => update('time', e.target.value)} style={inputStyle} />
              </div>
            </div>
            
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <label style={labelStyle}>장소 *</label>
              <input value={form.location} onChange={e => update('location', e.target.value)} style={inputStyle} placeholder="공연 장소" />
            </div>
            
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 16 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <label style={labelStyle}>티켓 금액 (원)</label>
                <input type="number" value={form.price} onChange={e => update('price', e.target.value)} style={inputStyle} />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <label style={labelStyle}>뒤풀이 정원 (명)</label>
                <input type="number" min="1" value={form.afterPartyLimit ?? ''} onChange={e => update('afterPartyLimit', e.target.value)} style={inputStyle} placeholder="비우면 제한 없음" />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <label style={labelStyle}>예매 상태</label>
                <select value={form.status} onChange={e => update('status', e.target.value)} style={inputStyle}>
                  <option value={OPEN}>예매 진행 중</option>
                  <option value={CLOSED}>예매 종료</option>
                </select>
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16, borderRadius: 10, background: 'var(--slate-50)', border: '1px solid var(--slate-200)' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 700, color: 'var(--slate-700)' }}>
                <input type="checkbox" checked={form.pricingMode === 'tiered'} onChange={(e) => togglePricingMode(e.target.checked)} style={{ width: 16, height: 16 }} />
                기간별 가격 사용 (얼리버드 등 기간에 따라 가격을 다르게 설정)
              </label>

              {form.pricingMode === 'tiered' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {form.priceTiers.map((t, idx) => {
                    const isLast = idx === form.priceTiers.length - 1;
                    const hasDate = t.until !== null && t.until !== undefined;
                    const hasQuantity = t.quantityLimit !== null && t.quantityLimit !== undefined;
                    const sold = soldByTier[t.id] || 0;
                    return (
                      <div key={t.id} style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 10, background: '#fff', border: '1px solid var(--slate-200)', borderRadius: 8 }}>
                        <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}>
                          <div style={{ flex: '1 1 100px' }}>
                            <label style={{ fontSize: 11, color: 'var(--slate-500)', display: 'block', marginBottom: 4 }}>구간 이름</label>
                            <input value={t.label} onChange={e => updateTier(t.id, { label: e.target.value })} placeholder="예: 얼리버드" style={{ ...inputStyle, padding: '8px 10px' }} />
                          </div>
                          <div style={{ flex: '1 1 100px' }}>
                            <label style={{ fontSize: 11, color: 'var(--slate-500)', display: 'block', marginBottom: 4 }}>가격 (원)</label>
                            <input type="number" value={t.price} onChange={e => updateTier(t.id, { price: e.target.value })} style={{ ...inputStyle, padding: '8px 10px' }} />
                          </div>
                          <div style={{ display: 'flex', gap: 4 }}>
                            <button type="button" onClick={() => moveTier(idx, -1)} disabled={idx === 0} style={{ background: '#f1f5f9', border: 'none', borderRadius: 4, width: 28, height: 28, cursor: idx === 0 ? 'not-allowed' : 'pointer', opacity: idx === 0 ? 0.4 : 1 }}>⬆️</button>
                            <button type="button" onClick={() => moveTier(idx, 1)} disabled={isLast} style={{ background: '#f1f5f9', border: 'none', borderRadius: 4, width: 28, height: 28, cursor: isLast ? 'not-allowed' : 'pointer', opacity: isLast ? 0.4 : 1 }}>⬇️</button>
                            {form.priceTiers.length > 1 && (
                              <button type="button" onClick={() => removeTier(t.id)} style={{ background: 'none', border: 'none', color: 'var(--red-500)', fontSize: 12, fontWeight: 700, cursor: 'pointer', padding: '0 6px' }}>삭제</button>
                            )}
                          </div>
                        </div>

                        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 4, borderTop: '1px dashed var(--slate-200)' }}>
                          <label style={{ fontSize: 11, color: 'var(--slate-500)' }}>마감 조건 (기간/수량을 각각 켜고 끌 수 있으며, 둘 다 켜면 먼저 도달한 쪽에서 마감됩니다)</label>

                          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, fontWeight: 700, color: 'var(--slate-700)' }}>
                            <input type="checkbox" checked={hasDate} onChange={e => updateTier(t.id, { until: e.target.checked ? (t.until || '') : null })} style={{ width: 14, height: 14 }} />
                            기간 제한 사용
                          </label>
                          {hasDate && (
                            <div style={{ flex: '1 1 180px' }}>
                              <label style={{ fontSize: 11, color: 'var(--slate-500)', display: 'block', marginBottom: 4 }}>
                                {isLast ? '마감 시각 (비워두면 계속 적용)' : '이 가격 마감 시각'}
                              </label>
                              <input type="datetime-local" value={t.until || ''} onChange={e => updateTier(t.id, { until: e.target.value })} style={{ ...inputStyle, padding: '8px 10px' }} />
                            </div>
                          )}

                          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, fontWeight: 700, color: 'var(--slate-700)' }}>
                            <input type="checkbox" checked={hasQuantity} onChange={e => updateTier(t.id, { quantityLimit: e.target.checked ? (t.quantityLimit || '') : null })} style={{ width: 14, height: 14 }} />
                            수량 제한 사용
                          </label>
                          {hasQuantity && (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                              <div style={{ flex: '1 1 160px' }}>
                                <label style={{ fontSize: 11, color: 'var(--slate-500)', display: 'block', marginBottom: 4 }}>한정 수량 (매)</label>
                                <input type="number" min="1" value={t.quantityLimit ?? ''} onChange={e => updateTier(t.id, { quantityLimit: e.target.value })} placeholder="예: 30" style={{ ...inputStyle, padding: '8px 10px' }} />
                              </div>
                              {show?.id && (
                                <div style={{ fontSize: 12, color: 'var(--slate-500)', fontWeight: 600 }}>
                                  현재 판매 {sold}매
                                  {Number(t.quantityLimit) > 0 && (
                                    <span style={{ color: sold >= Number(t.quantityLimit) ? 'var(--red-500)' : 'var(--slate-500)' }}>
                                      {' '}· 잔여 {Math.max(0, Number(t.quantityLimit) - sold)}매
                                    </span>
                                  )}
                                </div>
                              )}
                            </div>
                          )}

                          {!hasDate && !hasQuantity && (
                            <div style={{ fontSize: 11, color: 'var(--slate-400)' }}>마감 조건 없음 — 이 가격이 계속 적용됩니다.</div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                  <button type="button" onClick={addTier} className="btn-sm" style={{ alignSelf: 'flex-start' }}>+ 가격 구간 추가</button>
                  <div style={{ fontSize: 12, color: 'var(--slate-500)' }}>
                    구간은 위에서부터 순서대로 적용됩니다. 각 구간은 "기간"과 "한정 수량"을 각각 켜고 끌 수 있으며, 둘 다 켜두면 둘 중 하나라도 먼저 도달하는 순간 마감되고 다음 구간으로 자동 전환됩니다 (예: 24시간 내 20매 한정 → 24시간이 지나거나 20매가 먼저 팔리면 마감). 마지막 구간을 조건 없이 두면 그 가격이 계속 적용됩니다.
                  </div>
                </div>
              )}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <label style={labelStyle}>포스터 이미지 첨부 <span style={{ fontWeight: 400, color: 'var(--slate-500)', fontSize: 12 }}>(여러 장 선택 가능 · 클립보드 이미지 붙여넣기 Ctrl+V 지원)</span></label>
              <input type="file" accept="image/*" multiple onChange={e => { handleImageUpload(e.target.files); e.target.value = ''; }} style={{ ...inputStyle, padding: '8px' }} />
              {form.imageUrls.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 8 }}>
                  {form.imageUrls.map((url, idx) => (
                    <div key={idx} style={{ position: 'relative', width: 140, height: 140 }}>
                      <img src={url} style={{ width: '100%', height: '100%', borderRadius: 8, objectFit: 'cover', border: '1px solid var(--slate-200)', background: '#f8fafc' }} />
                      {idx === 0 && <span style={{ position: 'absolute', bottom: 4, left: 4, background: 'rgba(15,23,42,.7)', color: '#fff', fontSize: 11, fontWeight: 700, padding: '2px 6px', borderRadius: 4 }}>대표</span>}
                      <button type="button" onClick={() => removeImage(idx)} style={{ position: 'absolute', top: -8, right: -8, background: 'var(--red-500)', color: '#fff', border: 'none', borderRadius: '50%', width: 24, height: 24, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 14, fontWeight: 'bold', boxShadow: '0 2px 4px rgba(0,0,0,0.2)' }}>✕</button>
                    </div>
                  ))}
                </div>
              )}
            </div>
            
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <label style={labelStyle}>공연 상세 설명</label>
              <textarea rows={4} value={form.description} onChange={e => update('description', e.target.value)} style={{ ...inputStyle, height: 100, resize: 'vertical' }} placeholder="공연에 대한 설명을 입력하세요" />
            </div>

            <div style={{ borderTop: '1px solid var(--slate-100)', paddingTop: 24 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
                <div>
                  <h4 style={{ margin: 0, fontSize: 16, fontWeight: 800, color: 'var(--slate-900)' }}>커스텀 신청 항목 (폼 빌더)</h4>
                  <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--slate-500)' }}>예매자에게 추가로 받을 정보를 자유롭게 구성하세요. 드래그 핸들(⠿)로 순서를 바꿀 수 있어요.</p>
                </div>
                <button type="button" onClick={() => add('input_text')} className="btn-secondary" style={{ height: 36, padding: '0 16px', fontSize: 13, fontWeight: 700 }}>+ 항목 추가</button>
              </div>

              <div style={{ marginBottom: 24 }}>
                <h5 style={{ margin: '0 0 4px', fontSize: 14, fontWeight: 800, color: 'var(--emerald-600)' }}>공연 상세 설명 아래에 표시되는 항목</h5>
                <p style={{ margin: '0 0 10px', fontSize: 12, color: 'var(--slate-500)' }}>예매 팝업을 열지 않아도 공연 상세 화면에서 바로 보이는 항목입니다. (항목의 "표시 위치"를 변경해 이동)</p>
                {inlineItems.length === 0 ? (
                  <div style={{ padding: '20px 0', textAlign: 'center', background: '#f8fafc', borderRadius: 8, border: '1px dashed var(--slate-300)' }}>
                    <span style={{ fontSize: 13, color: 'var(--slate-400)', fontWeight: 600 }}>상세 설명 아래에 표시되는 항목이 없습니다.</span>
                  </div>
                ) : (
                  <DndContext sensors={dndSensors} collisionDetection={closestCenter} onDragEnd={handleInlineDragEnd}>
                    <SortableContext items={inlineItems.map(s => s.id)} strategy={verticalListSortingStrategy}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                        {inlineItems.map((s) => (
                          <SortableSectionItem key={s.id} section={s} onChange={sec} onRemove={del} />
                        ))}
                      </div>
                    </SortableContext>
                  </DndContext>
                )}
              </div>

              <div>
                <h5 style={{ margin: '0 0 4px', fontSize: 14, fontWeight: 800, color: 'var(--indigo-600)' }}>예매하기 팝업 안에서 표시되는 항목</h5>
                <p style={{ margin: '0 0 10px', fontSize: 12, color: 'var(--slate-500)' }}>신청자 성함/연락처 등 고정 항목을 포함해, 예매 버튼을 눌렀을 때 뜨는 팝업 안에서 보이는 항목입니다.</p>
                {popupItems.length === 0 ? (
                  <div style={{ padding: '20px 0', textAlign: 'center', background: '#f8fafc', borderRadius: 8, border: '1px dashed var(--slate-300)' }}>
                    <span style={{ fontSize: 13, color: 'var(--slate-400)', fontWeight: 600 }}>예매 팝업에 표시되는 항목이 없습니다.</span>
                  </div>
                ) : (
                  <DndContext sensors={dndSensors} collisionDetection={closestCenter} onDragEnd={handlePopupDragEnd}>
                    <SortableContext items={popupItems.map(s => s.id)} strategy={verticalListSortingStrategy}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                        {popupItems.map((s) => (
                          <SortableSectionItem key={s.id} section={s} onChange={sec} onRemove={del} />
                        ))}
                      </div>
                    </SortableContext>
                  </DndContext>
                )}
              </div>
            </div>
          </form>
        </div>
        
        <div style={{ padding: '16px 24px', borderTop: '1px solid var(--slate-100)', display: 'flex', justifyContent: 'flex-end', gap: 8, background: '#fafafa', borderBottomLeftRadius: 20, borderBottomRightRadius: 20 }}>
          <button type="button" onClick={onClose} disabled={isSaving} style={{ padding: '10px 24px', borderRadius: 8, border: '1px solid var(--slate-300)', background: 'transparent', color: 'var(--slate-600)', fontSize: 14, fontWeight: 700, cursor: 'pointer' }}>취소</button>
          <button type="submit" form="show-form" disabled={isSaving} className="btn-primary" style={{ padding: '10px 32px', borderRadius: 8, fontSize: 14, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 8 }}>
            {isSaving ? '저장 중...' : '저장하기'}
          </button>
        </div>
      </div>
    </div>
  );
}

function ShowDetailModal({ show, orders = [], members = [], externalBandMembers = [], participantIds = [], onToggleParticipant, onAddExternalParticipant, onClose, onEdit, isAdmin }) {
  const [newExternalName, setNewExternalName] = useState('');
  const [showOfficialOpen, setShowOfficialOpen] = useState(false);
  const [showExternalOpen, setShowExternalOpen] = useState(false);

  if (!show) return null;
  const formUrl = `${window.location.origin}/form/${getPublicFormId(show)}`;
  const officialParticipants = members.filter(member => participantIds.includes(member.id));
  const externalParticipants = externalBandMembers.filter(member => participantIds.includes(member.id));

  // 정식 회원 중 탈퇴 회원 제외
  const activeMembers = members.filter(m => m.status !== 'inactive');

  const copyUrl = () => {
    navigator.clipboard.writeText(formUrl);
    alert('신청 폼 링크가 복사되었습니다.');
  };

  const totalTickets = orders.reduce((sum, o) => sum + (Number(o.ticketCount) || 0), 0);
  const paidTickets = orders.reduce((sum, o) => sum + (o.depositStatus === '입금완료' ? (Number(o.ticketCount) || 0) : 0), 0);
  const unpaidTickets = totalTickets - paidTickets;
  const expectedRevenue = totalTickets * (Number(show.price || 0));
  const paidRevenue = paidTickets * (Number(show.price || 0));

  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 90, background: 'rgba(15,23,42,.5)', display: 'flex', justifyContent: 'center', alignItems: 'center', padding: 16 }}>
      <div style={{ width: '100%', maxWidth: '880px', background: '#fff', borderRadius: 20, boxShadow: '0 24px 80px rgba(15,23,42,.2)', display: 'flex', flexDirection: 'column', maxHeight: '90vh' }}>
        
        <div className="perf-modal-header">
          <div>
            <h3 style={{ margin: 0, fontSize: 24, fontWeight: 800, color: 'var(--slate-900)' }}>{show.title}</h3>
            <p style={{ margin: '8px 0 0', fontSize: 14, color: 'var(--slate-500)' }}>{fmtDT(show.date, show.time)} · {show.location}</p>
          </div>
          <div className="perf-modal-header-actions">
            <div className="perf-modal-btn-row">
              <button 
                type="button"
                onClick={() => window.open(`/manage/${show.id}?title=${encodeURIComponent(show.title || '')}`, '_blank')}
                className="perf-btn-dark-primary"
              >
                🎟️ 티켓 관리
              </button>
              {isAdmin && (
                <button 
                  type="button" 
                  onClick={onEdit} 
                  className="perf-btn-dark-secondary"
                >
                  ✏️ 수정
                </button>
              )}
              <button 
                type="button" 
                onClick={onClose} 
                className="perf-btn-outline"
              >
                닫기
              </button>
            </div>
          </div>
        </div>

        <div style={{ padding: '24px 30px 30px', overflowY: 'auto', flex: 1 }}>
          <div className="perf-modal-body-split">
            {/* 좌측: 예매 신청 폼 스마트폰 미리보기 */}
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
              <span style={{ fontSize: 12, fontWeight: 800, color: 'var(--slate-400)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>📱 예매 폼 미리보기 (모바일 환경)</span>
              <div className="mock-phone-container">
                <div className="mock-phone-screen">
                  {show.imageUrl ? (
                    <img src={show.imageUrl} style={{ width: '100%', height: '160px', objectFit: 'cover', display: 'block' }} alt="Poster" />
                  ) : (
                    <div style={{ height: 120, background: '#e2e8f0', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#94a3b8', fontSize: 13, fontWeight: 600 }}>포스터 이미지 없음</div>
                  )}
                  <div style={{ padding: 16 }}>
                    <h4 style={{ margin: '0 0 10px', fontSize: 16, fontWeight: 900, color: 'var(--slate-900)', lineHeight: 1.3 }}>{show.title}</h4>
                    <div style={{ background: '#fff', borderRadius: 10, padding: 12, display: 'grid', gap: 6, border: '1px solid #e2e8f0', fontSize: 11, marginBottom: 16 }}>
                      <div style={{ display: 'flex', gap: 6 }}><span style={{ color: '#64748b', minWidth: 44 }}>일시</span><span style={{ fontWeight: 700 }}>{fmtDT(show.date, show.time)}</span></div>
                      <div style={{ display: 'flex', gap: 6 }}><span style={{ color: '#64748b', minWidth: 44 }}>장소</span><span style={{ fontWeight: 700 }}>{show.location}</span></div>
                      <div style={{ display: 'flex', gap: 6 }}><span style={{ color: '#64748b', minWidth: 44 }}>금액</span><span style={{ fontWeight: 700 }}>{Number(show.price || 0).toLocaleString()}원 / 1매</span></div>
                    </div>

                    <div style={{ display: 'grid', gap: 12, opacity: 0.75, pointerEvents: 'none' }}>
                      <div>
                        <label style={{ fontSize: 11, fontWeight: 700, color: '#374151', display: 'block', marginBottom: 4 }}>신청자 성함 *</label>
                        <input type="text" placeholder="실명을 입력해주세요" disabled style={{ width: '100%', padding: '8px 10px', borderRadius: 6, border: '1px solid #cbd5e1', fontSize: 12, background: '#f8fafc' }} />
                      </div>
                      <div>
                        <label style={{ fontSize: 11, fontWeight: 700, color: '#374151', display: 'block', marginBottom: 4 }}>연락처 *</label>
                        <input type="text" placeholder="010-0000-0000" disabled style={{ width: '100%', padding: '8px 10px', borderRadius: 6, border: '1px solid #cbd5e1', fontSize: 12, background: '#f8fafc' }} />
                      </div>
                      <div>
                        <label style={{ fontSize: 11, fontWeight: 700, color: '#374151', display: 'block', marginBottom: 4 }}>신청 매수 *</label>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <button type="button" disabled style={{ width: 28, height: 28, borderRadius: 6, border: '1px solid #e2e8f0', background: '#fff', fontSize: 14 }}>-</button>
                          <div style={{ fontSize: 13, fontWeight: 700, minWidth: 24, textAlign: 'center' }}>1매</div>
                          <button type="button" disabled style={{ width: 28, height: 28, borderRadius: 6, border: '1px solid #e2e8f0', background: '#fff', fontSize: 14 }}>+</button>
                        </div>
                      </div>
                    </div>
                    
                    <button type="button" disabled style={{ width: '100%', marginTop: 24, padding: '10px 0', background: '#94a3b8', color: '#fff', border: 'none', borderRadius: 8, fontWeight: 700, fontSize: 13 }}>예매 신청하기 (미리보기)</button>
                  </div>
                </div>
              </div>
            </div>

            {/* 우측: 관리용 대시보드 통계 카드 */}
            <div style={{ display: 'grid', gap: 20, alignContent: 'start' }}>
              {card('공연 참여 회원', (
                <div style={{ display: 'grid', gap: 14 }}>
                  {officialParticipants.length === 0 && externalParticipants.length === 0 ? (
                    <div style={{ color: 'var(--slate-500)', fontSize: 13 }}>등록된 참여 회원이 없습니다.</div>
                  ) : (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                      {officialParticipants.map(member => (
                        <div key={member.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 10px', borderRadius: 999, background: 'var(--slate-50)', border: '1px solid var(--slate-200)', fontSize: 13 }}>
                          <span style={{ fontWeight: 800, color: 'var(--slate-800)' }}>{member.name}</span>
                          <span style={{ color: 'var(--slate-500)' }}>({member.part})</span>
                        </div>
                      ))}
                      {externalParticipants.map(member => (
                        <div key={member.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 10px', borderRadius: 999, background: 'var(--slate-50)', border: '1px solid var(--slate-200)', fontSize: 13 }}>
                          <span style={{ fontWeight: 800, color: 'var(--slate-800)' }}>{member.name}</span>
                          <span style={{ color: 'var(--blue-500)' }}>(외부)</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {isAdmin && (
                    <div style={{ borderTop: '1px solid var(--slate-100)', paddingTop: 12 }}>
                      <div 
                        onClick={() => setShowOfficialOpen(!showOfficialOpen)}
                        style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'pointer', marginBottom: 8 }}
                      >
                        <div style={{ fontSize: 12, fontWeight: 800, color: 'var(--slate-500)' }}>정식 회원 추가/해제</div>
                        <span style={{ fontSize: 10, color: 'var(--slate-400)' }}>{showOfficialOpen ? '▲ 닫기' : '▼ 펼치기'}</span>
                      </div>
                      
                      {showOfficialOpen && (
                        <div style={{ marginBottom: 16 }}>
                          {activeMembers.length === 0 ? (
                            <div style={{ color: 'var(--slate-400)', fontSize: 13 }}>등록된 활성 회원이 없습니다.</div>
                          ) : (
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 6 }}>
                              {activeMembers.map(member => {
                                const checked = participantIds.includes(member.id);
                                return (
                                  <label key={member.id} style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '7px 8px', borderRadius: 8, background: checked ? 'var(--blue-50)' : 'transparent', cursor: 'pointer', fontSize: 13 }}>
                                    <input type="checkbox" checked={checked} onChange={() => onToggleParticipant(show.id, member.id)} />
                                    <span style={{ fontWeight: 700, color: 'var(--slate-800)' }}>{member.name}</span>
                                    <span style={{ color: 'var(--slate-500)', fontSize: 11 }}>({member.part})</span>
                                  </label>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}

                      <div 
                        onClick={() => setShowExternalOpen(!showExternalOpen)}
                        style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'pointer', margin: '14px 0 8px' }}
                      >
                        <div style={{ fontSize: 12, fontWeight: 800, color: 'var(--slate-500)' }}>외부 참여자 추가/해제</div>
                        <span style={{ fontSize: 10, color: 'var(--slate-400)' }}>{showExternalOpen ? '▲ 닫기' : '▼ 펼치기'}</span>
                      </div>

                      {showExternalOpen && (
                        <div>
                          {externalBandMembers.length > 0 && (
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 6, marginBottom: 10 }}>
                              {externalBandMembers.map(member => {
                                const checked = participantIds.includes(member.id);
                                return (
                                  <label key={member.id} style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '7px 8px', borderRadius: 8, background: checked ? 'var(--blue-50)' : 'transparent', cursor: 'pointer', fontSize: 13 }}>
                                    <input type="checkbox" checked={checked} onChange={() => onToggleParticipant(show.id, member.id)} />
                                    <span style={{ fontWeight: 700, color: 'var(--slate-800)' }}>{member.name}</span>
                                    <span style={{ color: 'var(--blue-500)', fontSize: 11 }}>(외부)</span>
                                  </label>
                                );
                              })}
                            </div>
                          )}
                          <form
                            onSubmit={e => {
                              e.preventDefault();
                              onAddExternalParticipant(show.id, newExternalName);
                              setNewExternalName('');
                            }}
                            style={{ display: 'flex', gap: 8 }}
                          >
                            <input
                              type="text"
                              value={newExternalName}
                              onChange={e => setNewExternalName(e.target.value)}
                              placeholder="외부 참여자 이름"
                              style={{ flex: 1, padding: '7px 9px', borderRadius: 8, border: '1px solid var(--slate-200)', fontSize: 13 }}
                            />
                            <button type="submit" className="btn-sm">+ 추가</button>
                          </form>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}
              
              {/* 공연 기본 정보 및 링크 카드 */}
              {card('🔗 공연 신청 링크 공유', (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10, width: '100%', boxSizing: 'border-box' }}>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', width: '100%', boxSizing: 'border-box' }}>
                    <a 
                      href={formUrl} 
                      target="_blank" 
                      rel="noopener noreferrer"
                      title="클릭하여 새 탭에서 예매 신청 폼 열기"
                      style={{
                        flex: '1 1 0%',
                        minWidth: 0,
                        padding: '10px 14px',
                        borderRadius: 10,
                        border: '1.5px solid #e2e8f0',
                        fontSize: 13,
                        background: '#f8fafc',
                        color: '#2563eb',
                        fontWeight: 700,
                        textDecoration: 'underline',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        display: 'block',
                        boxSizing: 'border-box'
                      }}
                    >
                      {formUrl} ↗
                    </a>
                    <button
                      type="button"
                      onClick={copyUrl}
                      className="btn-secondary"
                      style={{
                        flex: '0 0 auto',
                        flexShrink: 0,
                        height: 40,
                        fontSize: 13,
                        padding: '0 16px',
                        fontWeight: 800,
                        whiteSpace: 'nowrap',
                        borderRadius: 10,
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        boxSizing: 'border-box'
                      }}
                    >
                      📋 링크 복사
                    </button>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--slate-500)', lineHeight: 1.6, fontWeight: 500, wordBreak: 'keep-all', marginTop: 4, whiteSpace: 'normal' }}>
                    ※ URL 클릭 시 새 탭에서 예매 폼이 바로 열리며, 우측 <b>'📋 링크 복사'</b> 버튼으로 주소를 클립보드에 간편하게 복사할 수 있습니다.
                  </div>
                </div>
              ))}

              {/* 예매 현황 카드 */}
              {card('📊 실시간 예매 신청 및 입금 현황', (
                <div style={{ display: 'grid', gap: 14 }}>
                  {/* 주요 숫자 요약 */}
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10, background: 'var(--slate-50)', padding: 14, borderRadius: 12, border: '1px solid var(--slate-100)' }}>
                    <div style={{ textAlign: 'center' }}>
                      <div style={{ fontSize: 11, color: 'var(--slate-400)', fontWeight: 600, marginBottom: 4 }}>총 신청 수량</div>
                      <div style={{ fontSize: 18, fontWeight: 800, color: 'var(--slate-800)' }}>{totalTickets}매</div>
                    </div>
                    <div style={{ textAlign: 'center', borderLeft: '1px solid var(--slate-200)', borderRight: '1px solid var(--slate-200)' }}>
                      <div style={{ fontSize: 11, color: 'var(--emerald-500)', fontWeight: 600, marginBottom: 4 }}>입금 완료</div>
                      <div style={{ fontSize: 18, fontWeight: 800, color: 'var(--emerald-600)' }}>{paidTickets}매</div>
                    </div>
                    <div style={{ textAlign: 'center' }}>
                      <div style={{ fontSize: 11, color: 'var(--amber-500)', fontWeight: 600, marginBottom: 4 }}>미입금 대기</div>
                      <div style={{ fontSize: 18, fontWeight: 800, color: 'var(--amber-600)' }}>{unpaidTickets}매</div>
                    </div>
                  </div>

                  {/* 정산 요약 */}
                  <div style={{ display: 'grid', gap: 8, fontSize: 14, padding: '4px 8px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span style={{ color: 'var(--slate-500)' }}>티켓 단가</span>
                      <span style={{ fontWeight: 600 }}>{Number(show.price || 0).toLocaleString()}원</span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', borderTop: '1px dotted var(--slate-200)', paddingTop: 8 }}>
                      <span style={{ color: 'var(--slate-500)' }}>입금 완료액</span>
                      <span style={{ fontWeight: 800, color: 'var(--emerald-600)' }}>{paidRevenue.toLocaleString()}원</span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span style={{ color: 'var(--slate-500)' }}>미입금액 (대기)</span>
                      <span style={{ fontWeight: 800, color: 'var(--amber-600)' }}>{((unpaidTickets) * (Number(show.price || 0))).toLocaleString()}원</span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', borderTop: '1px solid var(--slate-200)', paddingTop: 8, fontSize: 15 }}>
                      <span style={{ fontWeight: 800, color: 'var(--slate-800)' }}>예상 총 매출액</span>
                      <span style={{ fontWeight: 900, color: 'var(--blue-600)' }}>{expectedRevenue.toLocaleString()}원</span>
                    </div>
                  </div>

                  {/* 모바일 화면용 포스터 미리보기 추가 */}
                  {show.imageUrl && (
                    <div style={{ display: 'flex', gap: 12, alignItems: 'center', borderTop: '1px solid var(--slate-100)', paddingTop: 14 }}>
                      <img src={show.imageUrl} style={{ width: 44, height: 44, borderRadius: 6, objectFit: 'cover' }} alt="Poster Thumbnail" />
                      <div style={{ fontSize: 12, color: 'var(--slate-500)' }}>
                        <strong>포스터 등록 완료</strong><br/>
                        예매 화면 최상단과 SNS 링크 공유 카드에 노출됩니다.
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>

          </div>
        </div>
      </div>
    </div>
  );
}

import { useParams, useNavigate } from 'react-router-dom';

export default function PerformancePage() {
  const [shows, setShows] = useState([]);
  const [orders, setOrders] = useState([]);
  const [editing, setEditing] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [showTrash, setShowTrash] = useState(false);
  const { isAdmin } = useAuth();
  const { state: appState, dispatch } = useApp();
  const { members, performanceParticipants = {}, bandMembers = {} } = appState;
  const externalBandMembers = Object.values(bandMembers)
    .filter(member => member?.type === 'external' && member.id && member.name);
  
  const { id: paramId } = useParams();
  const navigate = useNavigate();
  
  const detail = useMemo(() => {
    return paramId ? shows.find(show => String(show.id) === String(paramId)) : null;
  }, [paramId, shows]);

  const setDetail = (show) => {
    if (show) {
      navigate(`/admin/concerts/${show.id}`);
    } else {
      navigate('/admin/concerts');
    }
  };

  useEffect(() => {
    async function loadData() {
      // First try to load from Firebase
      let fbConcerts = await firebaseStorage.loadConcerts();
      let fbOrders = await firebaseStorage.loadOrders();

      // null = 읽기 실패. "비어 있음"과 구분해서, 실패 시에는 빈 화면과 함께 저장을 잠근다.
      // (로컬 저장소는 데이터 저장소가 아니므로 어떤 사본도 쓰지 않는다)
      const failed = fbConcerts === null || fbOrders === null;
      setLoadFailed(failed);
      if (fbConcerts === null) fbConcerts = [];
      if (fbOrders === null) fbOrders = [];

      const normalizedShows = normShows(fbConcerts);
      setShows(normalizedShows);
      setOrders(fbOrders);
      dispatch({ type: 'SET_SHOWS', shows: normalizedShows });
      setIsLoading(false);
    }
    loadData();
  }, []);

  const activeShows = useMemo(() => shows.filter(s => !s.deletedAt), [shows]);
  const trashedShows = useMemo(
    () => shows.filter(s => s.deletedAt).sort((a, b) => (b.deletedAt || '').localeCompare(a.deletedAt || '')),
    [shows]
  );

  const showsByYear = useMemo(() => {
    const grouped = {};
    const sortedShows = [...activeShows].sort((a, b) => score(b.date, b.time) - score(a.date, a.time));
    sortedShows.forEach(show => {
      const year = show.date ? show.date.slice(0, 4) : '기타';
      if (!grouped[year]) grouped[year] = [];
      grouped[year].push(show);
    });
    return Object.keys(grouped).sort((a, b) => b.localeCompare(a)).map(year => ({ year, shows: grouped[year] }));
  }, [activeShows]);

  // 서버가 돌려준 최신 목록으로 화면 상태를 맞춘다 (화면의 옛 목록을 서버에 쓰는 일은 없다).
  const applyServerShows = (list) => {
    const normalized = normShows(list);
    setShows(normalized);
    dispatch({ type: 'SET_SHOWS', shows: normalized });
    return normalized;
  };

  const saveShow = async (next) => {
    if (loadFailed) { alert(LOAD_FAILED_MSG); return false; }
    const [cleaned] = normShows([next]);
    const list = await firebaseStorage.upsertShow(cleaned);
    if (!list) {
      alert('클라우드 저장에 실패했습니다. 사진 용량이 너무 커서 전체 저장 용량 한도를 초과했을 수 있습니다.\n사진 장수를 줄이거나 다시 시도해주세요. 변경 내용은 저장되지 않았습니다.');
      return false;
    }
    applyServerShows(list);
    return true;
  };

  const toggleParticipant = (showId, memberId) => {
    const current = Array.isArray(performanceParticipants[showId])
      ? performanceParticipants[showId]
      : [];
    const nextMemberIds = current.includes(memberId)
      ? current.filter(id => id !== memberId)
      : [...current, memberId];

    dispatch({
      type: 'SET_PERFORMANCE_PARTICIPANTS',
      performanceParticipants: {
        ...performanceParticipants,
        [showId]: nextMemberIds,
      },
    });
  };

  const addExternalParticipant = (showId, name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const id = `external:ext${Date.now()}`;
    dispatch({ type: 'ADD_BAND_MEMBER', bandMember: { id, type: 'external', name: trimmed } });

    const current = Array.isArray(performanceParticipants[showId])
      ? performanceParticipants[showId]
      : [];
    dispatch({
      type: 'SET_PERFORMANCE_PARTICIPANTS',
      performanceParticipants: {
        ...performanceParticipants,
        [showId]: [...current, id],
      },
    });
  };


  // 삭제는 바로 영구 삭제하지 않고 휴지통으로 이동 (소프트 삭제).
  // 연결된 예매 주문/참여자 기록도 그대로 보존된다.
  const delShow = async (id, e) => {
    if (e) e.stopPropagation();
    if (loadFailed) { alert(LOAD_FAILED_MSG); return; }
    if (!window.confirm('공연을 휴지통으로 이동할까요? (휴지통에서 복구하거나 완전히 삭제할 수 있습니다)')) return;
    const list = await firebaseStorage.patchShow(id, { deletedAt: new Date().toISOString() });
    if (!Array.isArray(list)) { alert(list === 'missing' ? '서버에 없는 공연입니다. 새로고침해 주세요.' : SAVE_FAILED_MSG); return; }
    applyServerShows(list);
    if (detail?.id === id) setDetail(null);
  };

  const restoreShow = async (id, e) => {
    if (e) e.stopPropagation();
    if (loadFailed) { alert(LOAD_FAILED_MSG); return; }
    const list = await firebaseStorage.patchShow(id, { deletedAt: null });
    if (!Array.isArray(list)) { alert(list === 'missing' ? '서버에 없는 공연입니다. 새로고침해 주세요.' : SAVE_FAILED_MSG); return; }
    applyServerShows(list);
  };

  const permanentlyDeleteShow = async (id, e) => {
    if (e) e.stopPropagation();
    if (!PERMANENT_DELETE_ENABLED) {
      alert('데이터 보호를 위해 공연 완전 삭제 기능이 비활성화되어 있습니다.');
      return;
    }
    if (loadFailed) { alert(LOAD_FAILED_MSG); return; }
    if (!window.confirm('이 공연을 완전히 삭제할까요? 연결된 예매 주문/참여자 기록도 함께 삭제되며, 되돌릴 수 없습니다.')) return;
    const list = await firebaseStorage.removeShow(id);
    if (!Array.isArray(list)) { alert(SAVE_FAILED_MSG); return; }
    const nextOrders = await firebaseStorage.patchOrders(all => all.filter(o => String(o.concertId) !== String(id)), { allowEmpty: true });
    applyServerShows(list);
    if (Array.isArray(nextOrders)) setOrders(nextOrders);
    dispatch({ type: 'DELETE_PERFORMANCE_PARTICIPANTS', showId: id });
    if (detail?.id === id) setDetail(null);
  };

  const editShow = (show, e) => {
    if (e) e.stopPropagation();
    setEditing(show);
  };

  return (
    <div className="page fade-in">
      <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 10, marginBottom: 24 }}>
        {isAdmin && (
          <button
            className="btn-secondary"
            onClick={() => setShowTrash(v => !v)}
            style={{ padding: '10px 16px', borderRadius: 8, fontSize: 14, fontWeight: 700, whiteSpace: 'nowrap' }}
          >
            {showTrash ? '← 목록으로' : `🗑️ 휴지통 (${trashedShows.length})`}
          </button>
        )}
        {isAdmin && !showTrash && (
          <button className="btn-primary" onClick={() => setEditing(blankShow)} style={{ padding: '10px 16px', borderRadius: 8, fontSize: 14, fontWeight: 700, whiteSpace: 'nowrap' }}>
            + 새 공연 등록
          </button>
        )}
      </div>

      {isAdmin && showTrash ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {trashedShows.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '60px 0', background: '#fff', borderRadius: 12, border: '1px solid var(--slate-200)' }}>
              <p style={{ color: 'var(--slate-500)', fontSize: 15 }}>휴지통이 비어 있습니다.</p>
            </div>
          ) : (
            trashedShows.map(show => (
              <div key={show.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: 16, borderRadius: 12, border: '1px solid var(--slate-200)', background: '#fff' }}>
                <div>
                  <strong style={{ fontSize: 15, color: 'var(--slate-800)' }}>{show.title}</strong>
                  <div style={{ fontSize: 13, color: 'var(--slate-500)', marginTop: 4 }}>
                    🗓️ {fmtDT(show.date, show.time)} · 📍 {show.location}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--slate-400)', marginTop: 4 }}>
                    삭제 시각: {show.deletedAt ? new Date(show.deletedAt).toLocaleString('ko-KR') : '-'}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button onClick={(e) => restoreShow(show.id, e)} style={{ background: 'var(--slate-100)', color: 'var(--slate-700)', border: 'none', borderRadius: 6, padding: '6px 10px', fontSize: 12, fontWeight: 700, cursor: 'pointer' }}>복구</button>
                  <button disabled={!PERMANENT_DELETE_ENABLED} title="데이터 보호를 위해 비활성화되었습니다" onClick={(e) => permanentlyDeleteShow(show.id, e)} style={{ background: 'var(--slate-100)', color: 'var(--red-500)', border: 'none', borderRadius: 6, padding: '6px 10px', fontSize: 12, fontWeight: 700, cursor: PERMANENT_DELETE_ENABLED ? 'pointer' : 'not-allowed', opacity: PERMANENT_DELETE_ENABLED ? 1 : 0.55 }}>완전 삭제</button>
                </div>
              </div>
            ))
          )}
        </div>
      ) : isLoading ? (
        <div className="card card-pad" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '80px 0', gap: 16 }}>
          <div className="loading-spinner" style={{ width: 40, height: 40, borderWidth: 4 }}></div>
          <p className="loading-text" style={{ color: 'var(--slate-500)', fontSize: 15, fontWeight: 600, margin: 0 }}>공연 정보를 불러오는 중입니다...</p>
          <div className="loading-hint">로딩이 오래 걸리면 새로고침해 주세요.</div>
        </div>
      ) : showsByYear.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '60px 0', background: '#fff', borderRadius: 12, border: '1px solid var(--slate-200)' }}>
          <p style={{ color: 'var(--slate-500)', fontSize: 15 }}>등록된 공연이 없습니다.</p>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 40 }}>
          {showsByYear.map(({ year, shows }) => (
            <div key={year}>
              <h2 style={{ fontSize: 20, fontWeight: 800, color: 'var(--slate-800)', marginBottom: 16, paddingBottom: 8, borderBottom: '2px solid var(--slate-100)' }}>
                {year}년 <span style={{ fontSize: 14, color: 'var(--slate-400)', fontWeight: 600, marginLeft: 8 }}>총 {shows.length}건</span>
              </h2>
              <div style={{ 
                display: 'grid', 
                gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', 
                gap: 20 
              }}>
                {shows.map(show => (
                  <div 
                    key={show.id}
                    onClick={() => setDetail(show)}
                    style={{ 
                      position: 'relative',
                      border: '1px solid var(--slate-200)', 
                      borderRadius: 16, 
                      padding: 16, 
                      cursor: 'pointer', 
                      backgroundColor: '#fff',
                      display: 'flex',
                      flexDirection: 'column',
                      transition: 'transform 0.2s, box-shadow 0.2s',
                      boxShadow: '0 4px 6px -1px rgba(0,0,0,0.05)'
                    }}
                    onMouseEnter={e => {
                      e.currentTarget.style.transform = 'translateY(-4px)';
                      e.currentTarget.style.boxShadow = '0 10px 15px -3px rgba(0,0,0,0.1)';
                    }}
                    onMouseLeave={e => {
                      e.currentTarget.style.transform = 'none';
                      e.currentTarget.style.boxShadow = '0 4px 6px -1px rgba(0,0,0,0.05)';
                    }}
                  >
                    <div style={{ 
                      width: '100%', 
                      aspectRatio: '16/9', 
                      background: show.imageUrl ? `url(${show.imageUrl}) center/cover` : '#f1f5f9', 
                      borderRadius: 12, 
                      marginBottom: 16,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      color: 'var(--slate-400)',
                      fontSize: 14,
                      fontWeight: 600
                    }}>
                      {!show.imageUrl && '포스터 없음'}
                    </div>

                    {isAdmin && (
                      <div style={{ position: 'absolute', top: 24, right: 24, display: 'flex', gap: 6 }}>
                        <button 
                          onClick={(e) => editShow(show, e)} 
                          style={{ background: 'rgba(255,255,255,0.9)', border: '1px solid var(--slate-200)', borderRadius: 6, padding: '6px 10px', fontSize: 12, fontWeight: 700, color: 'var(--blue-600)', cursor: 'pointer', backdropFilter: 'blur(4px)' }}
                        >수정</button>
                        <button 
                          onClick={(e) => delShow(show.id, e)} 
                          style={{ background: 'rgba(255,255,255,0.9)', border: '1px solid var(--slate-200)', borderRadius: 6, padding: '6px 10px', fontSize: 12, fontWeight: 700, color: 'var(--red-500)', cursor: 'pointer', backdropFilter: 'blur(4px)' }}
                        >삭제</button>
                      </div>
                    )}

                    <div style={{ flex: 1 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8, marginBottom: 8 }}>
                        <h3 style={{ fontSize: 18, fontWeight: 800, margin: 0, color: 'var(--slate-900)', lineHeight: 1.3, wordBreak: 'keep-all' }}>{show.title}</h3>
                        <span className={`badge ${show.status === CLOSED ? 'badge-gray-light' : 'badge-success-light'}`} style={{ whiteSpace: 'nowrap' }}>
                          {show.status === CLOSED ? '종료' : '예매 중'}
                        </span>
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13, color: 'var(--slate-500)' }}>
                        <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>🗓️ {fmtDT(show.date, show.time)}</span>
                        <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>📍 {show.location}</span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {editing && <ShowFormModal show={editing === blankShow ? null : editing} orders={orders} onClose={() => setEditing(null)} onSave={saveShow} />}
      {detail && <ShowDetailModal
        show={detail}
        orders={filterOrdersForShow(orders, detail)}
        members={members}
        externalBandMembers={externalBandMembers}
        participantIds={performanceParticipants[detail.id] || []}
        onToggleParticipant={toggleParticipant}
        onAddExternalParticipant={addExternalParticipant}
        onClose={() => setDetail(null)}
        onEdit={() => { setEditing(detail); setDetail(null); }}
        isAdmin={isAdmin}
      />}
    </div>
  );
}
