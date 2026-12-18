// 증빙 사진 공통 처리 (공연 정산 지출 증빙, 입출금 거래 증빙이 함께 쓴다)

// 증빙(영수증) 사진 압축: Firestore 문서 1개(1MiB)에 넉넉히 들어가면서 글자가 읽히는 수준을 유지한다.
const RECEIPT_BUDGET = 220 * 1024; // base64 문자 수 기준
// 영수증은 지출 1건당 별도 문서에 보관한다. Firestore 문서 1MiB 제한을 피하기 위해
// 한 건에는 최대 4장을 허용하고, 압축된 이미지 총량도 보수적으로 제한한다.
export const MAX_RECEIPT_IMAGES = 4;
export const RECEIPT_TOTAL_BUDGET = 820 * 1024;
const RECEIPT_STAGES = [[1600, 0.72], [1400, 0.6], [1200, 0.55], [1000, 0.5], [800, 0.45]];
export const compressReceiptImage = (file) => new Promise((resolve, reject) => {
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
      let result = render(RECEIPT_STAGES[0][0], RECEIPT_STAGES[0][1]);
      for (let i = 1; i < RECEIPT_STAGES.length && result.length > RECEIPT_BUDGET; i += 1) {
        result = render(RECEIPT_STAGES[i][0], RECEIPT_STAGES[i][1]);
      }
      resolve(result);
    };
    img.onerror = () => reject(new Error('이미지를 불러올 수 없습니다.'));
    img.src = e.target.result;
  };
  reader.onerror = () => reject(new Error('파일을 읽을 수 없습니다.'));
  reader.readAsDataURL(file);
});

// 이전 버전의 { image, name } 문서도 새 배열 형식과 똑같이 표시한다.
export const receiptImagesOf = (data) => {
  if (Array.isArray(data?.images)) {
    return data.images
      .filter(item => item && typeof item.image === 'string' && item.image)
      .map(item => ({ image: item.image, name: String(item.name || '') }));
  }
  return data?.image ? [{ image: data.image, name: String(data.name || '') }] : [];
};
