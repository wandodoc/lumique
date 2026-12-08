import { useEffect, useState } from 'react';

// 증빙 사진 전체 보기: 화면 전체에 맞춰 보여 주고, 사진을 누르면 원본 크기로 키워 스크롤해서 볼 수 있다.
export default function ImageFullView({ src, alt = '증빙 사진', onClose }) {
  const [zoomed, setZoomed] = useState(false);
  useEffect(() => {
    const onKey = (event) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div onClick={event => { event.stopPropagation(); onClose(); }}
      style={{ position: 'fixed', inset: 0, zIndex: 400, background: 'rgba(0, 0, 0, .92)', overflow: 'auto', display: 'flex', alignItems: zoomed ? 'flex-start' : 'center', justifyContent: zoomed ? 'flex-start' : 'center' }}>
      <img src={src} alt={alt} onClick={event => { event.stopPropagation(); setZoomed(v => !v); }}
        title={zoomed ? '눌러서 화면에 맞추기' : '눌러서 원본 크기로 보기'}
        style={zoomed
          ? { maxWidth: 'none', maxHeight: 'none', cursor: 'zoom-out', margin: 'auto' }
          : { maxWidth: '100vw', maxHeight: '100dvh', objectFit: 'contain', cursor: 'zoom-in' }} />
      <div onClick={event => event.stopPropagation()} style={{ position: 'fixed', top: 12, right: 12, display: 'flex', gap: 8 }}>
        <button type="button" onClick={() => setZoomed(v => !v)} style={{ height: 40, padding: '0 14px', borderRadius: 10, border: '1px solid rgba(255,255,255,.35)', background: 'rgba(15, 23, 42, .75)', color: '#fff', fontSize: 13, fontWeight: 800, cursor: 'pointer' }}>{zoomed ? '화면에 맞추기' : '원본 크기'}</button>
        <button type="button" aria-label="전체 보기 닫기" onClick={onClose} style={{ width: 40, height: 40, borderRadius: 10, border: '1px solid rgba(255,255,255,.35)', background: 'rgba(15, 23, 42, .75)', color: '#fff', fontSize: 16, fontWeight: 800, cursor: 'pointer' }}>✕</button>
      </div>
    </div>
  );
}
