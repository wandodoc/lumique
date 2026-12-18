import { FieldPath, deleteDoc, deleteField, doc, getDoc, getDocFromServer, onSnapshot, runTransaction, setDoc } from "firebase/firestore";
import { db } from "../firebase";
import { countSoldByTier } from './pricing';
import { getRelatedShowIds } from './performances';
import { isFirestoreDocumentAbsent } from './mainStateGuards';

const DOC_REF = doc(db, "club_ledger", "main_state");
const SETTINGS_REF = doc(db, "club_ledger", "settings");

// ─────────────────────────────────────────────────────────────────────────────
// 저장 원칙 (2026-10-24 공연 데이터 유실 사고 이후)
//  1. Firestore가 유일한 저장소다. localStorage는 데이터 저장소로 쓰지 않는다.
//  2. 읽기 실패("undefined"/"null")와 문서 없음("null"/"[]")을 구분한다. 읽기 실패를 "비어 있음"으로
//     취급해 로컬 상태로 덮어쓰면 서버 데이터가 통째로 사라진다.
//  3. 목록(shows, orders)은 화면이 들고 있던 배열을 그대로 쓰지 않는다. 반드시 서버의 최신 목록을
//     읽어 와서 항목 단위로 병합(upsert/patch/remove)한 뒤 쓴다. 오래 열어 둔 탭의 옛 목록이
//     다른 기기에서 저장한 내용을 덮어쓰는 사고(2026-10-27)를 막기 위해서다.
//  4. 서버에 데이터가 있는 목록 필드를 빈 배열로 덮어쓰는 쓰기는 저장 계층에서 한 번 더 막는다.
//  5. (2026-11-09 사고 이후) 메인 상태(회원·거래·밴드 등)도 통째로 올리지 않는다. 화면은 "직전에
//     동기화한 상태와 지금 상태의 차이"만 계산해 applyMainStateDiff로 보내고, 저장 계층은 서버 최신
//     문서를 읽어 그 차이(항목 추가/수정/삭제, 맵 키 설정/삭제)만 적용한다. 오래 열어 둔 탭이 할 수
//     있는 최악은 자기 조작 몇 건이지, 전체를 과거로 되돌리는 일은 구조적으로 불가능하다.
//     (추가로 firestore.rules가 lastUpdated 역행·목록 급감 쓰기를 서버에서 거부한다.)
//
// 읽기 반환값
//  - loadData   : object | null(문서 없음) | undefined(읽기 실패)
//  - loadConcerts / loadOrders : array([] = 비어 있음) | null(읽기 실패)
//  - loadSettings : object({} = 문서 없음) | undefined(읽기 실패)
// ─────────────────────────────────────────────────────────────────────────────

async function readMainDoc() {
  const snap = await getDoc(DOC_REF);
  return snap.exists() ? snap.data() : null;
}

const clone = (v) => JSON.parse(JSON.stringify(v));

// 서버에 이미 데이터가 있는 컬렉션 필드를 빈 배열로 덮어쓰려는 시도를 차단한다.
const PROTECTED_LIST_FIELDS = ['shows', 'orders', 'transactions', 'members'];
// 한 번의 저장에서 서버 항목이 이 개수보다 많이 사라지면 옛 목록으로 간주해 차단한다 (정상 삭제는 1건씩 일어난다).
const MAX_DROPPED_PER_SAVE = 3;
async function stripEmptyOverwrites(payload, current) {
  const emptyFields = PROTECTED_LIST_FIELDS.filter(k => Array.isArray(payload[k]) && payload[k].length === 0);
  if (emptyFields.length === 0) return payload;
  const server = current === undefined ? await readMainDoc() : current; // 실패 시 throw → 호출자에서 저장 실패로 처리
  const next = { ...payload };
  for (const k of emptyFields) {
    if (Array.isArray(server?.[k]) && server[k].length > 0) {
      console.error(`[firebaseStorage] '${k}' 필드를 빈 배열로 덮어쓰려는 시도를 차단했습니다 (서버에 ${server[k].length}건 존재).`);
      delete next[k];
    }
  }
  return next;
}

// 서버 최신 목록을 읽어 updater로 변환한 뒤 저장한다. 성공 시 저장된 목록, 실패 시 null.
// updater가 'missing'을 반환하면 저장하지 않고 'missing'을 돌려준다.
async function readModifyWriteList(field, updater, { allowEmpty = false } = {}) {
  try {
    return await runTransaction(db, async (transaction) => {
      const snapshot = await transaction.get(DOC_REF);
      const current = snapshot.exists() ? snapshot.data() : null;
      const list = Array.isArray(current?.[field]) ? current[field] : [];
      const result = updater(list);
      if (result === 'missing') return 'missing';
      if (!Array.isArray(result)) return null;
      const next = clone(result);
      if (next.length === 0 && !allowEmpty && list.length > 0) {
        console.error(`[firebaseStorage] '${field}' 목록을 비우는 쓰기를 차단했습니다 (서버에 ${list.length}건 존재).`);
        return null;
      }
      transaction.set(DOC_REF, { [field]: next }, { merge: true });
      return next;
    });
  } catch (e) {
    console.error(`Firebase ${field} write error:`, e);
    return null;
  }
}

const sameId = (a, b) => String(a) === String(b);
// 목록 항목의 식별자: 거래/회원/곡은 id, 공연 키 목록(performances)은 key.
export const listItemKey = (item) => item?.id ?? item?.key ?? JSON.stringify(item);

export const firebaseStorage = {
  loadData: async () => {
    try {
      return await readMainDoc();
    } catch (e) {
      console.error("Firebase Load Error:", e);
      return undefined;
    }
  },
  // 메인 상태 자동 저장 전용. 화면이 계산한 "차이"만 서버 최신 문서에 적용한다.
  //  diff = { lists: { [field]: { upserts: [item], removeIds: [id] } },
  //           maps:  { [field]: { set: { [key]: value }, remove: [key] } },
  //           lastUpdated: string }
  // 반환: 'saved' | 'stale'(한 번에 너무 많은 삭제) | 'missing'(문서 없음) | 'error'
  applyMainStateDiff: async (diff) => {
    try {
      return await runTransaction(db, async (transaction) => {
        const snapshot = await transaction.get(DOC_REF);
        if (!snapshot.exists()) return 'missing';
        const server = snapshot.data() || {};
        const args = [];
        for (const [field, change] of Object.entries(diff?.lists || {})) {
          const upserts = Array.isArray(change?.upserts) ? change.upserts : [];
          const removeIds = new Set((Array.isArray(change?.removeIds) ? change.removeIds : []).map(String));
          if (upserts.length === 0 && removeIds.size === 0) continue;
          if (removeIds.size > MAX_DROPPED_PER_SAVE) {
            console.error(`[firebaseStorage] '${field}'에서 한 번에 ${removeIds.size}건을 지우는 저장을 차단했습니다.`);
            return 'stale';
          }
          const current = Array.isArray(server[field]) ? server[field] : [];
          const byKey = new Map(current.map(item => [String(listItemKey(item)), item]));
          for (const id of removeIds) byKey.delete(id);
          for (const item of upserts) byKey.set(String(listItemKey(item)), clone(item));
          const next = [...byKey.values()];
          if (field === 'transactions') next.sort((a, b) => String(b?.datetime || '').localeCompare(String(a?.datetime || '')));
          args.push(new FieldPath(field), next);
        }
        for (const [field, change] of Object.entries(diff?.maps || {})) {
          for (const [key, value] of Object.entries(change?.set || {})) args.push(new FieldPath(field, key), clone(value));
          for (const key of (Array.isArray(change?.remove) ? change.remove : [])) args.push(new FieldPath(field, key), deleteField());
        }
        if (args.length === 0) return 'saved';
        if (typeof diff?.lastUpdated === 'string') args.push(new FieldPath('lastUpdated'), diff.lastUpdated);
        transaction.update(DOC_REF, ...args);
        return 'saved';
      });
    } catch (e) {
      console.error("Firebase Save Error:", e);
      return 'error';
    }
  },
  // 설정 화면의 명시적 복원 등 사람이 확인한 쓰기. 빈 배열 덮어쓰기만 막고 나머지는 그대로 쓴다.
  saveData: async (state) => {
    try {
      const sanitized = await stripEmptyOverwrites(clone(state));
      if (Object.keys(sanitized).length === 0) return false;
      await setDoc(DOC_REF, sanitized, { merge: true });
      return true;
    } catch (e) {
      console.error("Firebase Save Error:", e);
      return false;
    }
  },
  initializeMainStateIfAbsent: async (state) => {
    try {
      return await runTransaction(db, async (transaction) => {
        const snapshot = await transaction.get(DOC_REF);
        if (!isFirestoreDocumentAbsent(snapshot)) return 'exists';
        transaction.set(DOC_REF, clone(state));
        return 'created';
      });
    } catch (e) {
      console.error('Firebase initial document creation error:', e);
      return 'error';
    }
  },

  // ── 공연(shows) ──────────────────────────────────────────────────────────
  loadConcerts: async () => {
    try {
      const data = await readMainDoc();
      return Array.isArray(data?.shows) ? data.shows : [];
    } catch (e) {
      console.error("Firebase Load Concerts Error:", e);
      return null;
    }
  },
  // 예매 폼의 "초대해 준 공연자" 검색용: 이 공연에 등록된 참가자의 id·이름만 돌려준다.
  // 반환: [{ id, name }] (등록된 참가자가 없으면 []) | null(읽기 실패)
  loadShowPerformers: async (show) => {
    try {
      const data = await readMainDoc();
      const participants = data?.performanceParticipants && typeof data.performanceParticipants === 'object' ? data.performanceParticipants : {};
      const members = Array.isArray(data?.members) ? data.members : [];
      const bandMembers = data?.bandMembers && typeof data.bandMembers === 'object' ? data.bandMembers : {};
      const seen = new Set();
      const list = [];
      getRelatedShowIds(show).forEach(showId => {
        (Array.isArray(participants[showId]) ? participants[showId] : []).forEach(id => {
          const name = String(members.find(m => m.id === id)?.name || bandMembers[id]?.name || '').trim();
          if (!name || seen.has(name)) return;
          seen.add(name);
          list.push({ id, name });
        });
      });
      return list.sort((a, b) => a.name.localeCompare(b.name));
    } catch (e) {
      console.error("Firebase Load Show Performers Error:", e);
      return null;
    }
  },
  // 공연 1건 추가/수정. 화면의 목록이 아니라 서버 최신 목록에 병합한다.
  // 기존 공연은 통째로 바꾸지 않고 넘겨받은 필드만 덮어쓴다. 공연 수정 폼은 기본 정보(제목·일시·가격 등)만 알고 있어서,
  // 통째로 바꾸면 폼에 없는 정산(settlement)·좌석 배치(tables)·후원금·뒤풀이 그룹 정보가 모두 지워진다 (2026-12-18 사고).
  upsertShow: (show) => readModifyWriteList('shows', list => (
    list.some(s => sameId(s.id, show.id)) ? list.map(s => (sameId(s.id, show.id) ? { ...s, ...show } : s)) : [...list, show]
  )),
  // Backfill-only insert: never replaces an existing show and never recreates
  // a missing main document. Explicit aliases are considered the same identity.
  insertShowIfAbsent: async (show) => {
    try {
      return await runTransaction(db, async (transaction) => {
        const snapshot = await transaction.get(DOC_REF);
        if (!snapshot.exists()) return { status: 'missing' };
        const current = snapshot.data();
        if (!Array.isArray(current?.shows)) return { status: 'invalid' };
        const relatedIds = new Set(getRelatedShowIds(show));
        if (current.shows.some(existing => relatedIds.has(String(existing?.id || '')))) {
          return { status: 'exists', shows: current.shows };
        }
        const shows = [...current.shows, clone(show)];
        transaction.set(DOC_REF, { shows }, { merge: true });
        return { status: 'created', shows };
      });
    } catch (e) {
      console.error('Firebase backfill insert error:', e);
      return { status: 'error' };
    }
  },
  // 공연 1건에 부분 변경(좌석 배치, 가격 구간, 후원금 등)을 병합한다. 서버에 없으면 'missing'.
  patchShow: (id, patch) => readModifyWriteList('shows', list => {
    if (!list.some(s => sameId(s.id, id))) return 'missing';
    const updatedAt = new Date().toISOString();
    return list.map(s => (sameId(s.id, id) ? { ...s, ...patch, updatedAt } : s));
  }),
  // 입출금 거래 1건과 공연 정산 지출들의 연결을 한 번에 맞춘다 (입출금 내역 화면에서 사용).
  // targets: Set("<공연id>::<지출id>") — 여기에 든 지출은 이 거래에 연결하고, 이 거래에 연결돼 있던 나머지는 푼다.
  // 서버의 최신 공연 목록 위에서 해당 지출의 tx 필드만 바꾸므로, 화면이 오래돼도 다른 정산 내용을 덮어쓰지 않는다.
  // net: 상계 거래(다시 입금된 금액)를 뺀 실제 금액. 없으면 거래 금액 그대로.
  setTransactionExpenseLinks: (tx, targets, net) => readModifyWriteList('shows', list => {
    const amount = Number(tx.amount) || 0;
    const snapshot = { id: tx.id, datetime: tx.datetime || '', description: tx.description || '', amount, net: Number.isFinite(Number(net)) ? Number(net) : amount };
    const updatedAt = new Date().toISOString();
    return list.map(show => {
      const expenses = show?.settlement?.expenses;
      if (!Array.isArray(expenses)) return show;
      let changed = false;
      const next = expenses.map(e => {
        const want = targets.has(`${show.id}::${e.id}`);
        const linked = e?.tx?.id === tx.id;
        if (want && !linked) { changed = true; return { ...e, tx: snapshot }; }
        if (!want && linked) { changed = true; const { tx: _drop, ...rest } = e; return rest; }
        return e;
      });
      return changed ? { ...show, settlement: { ...show.settlement, expenses: next }, updatedAt } : show;
    });
  }),
  // 공연 1건 영구 삭제 (마지막 공연을 지우는 것은 명시적 의도이므로 허용).
  removeShow: (id) => readModifyWriteList('shows', list => list.filter(s => !sameId(s.id, id)), { allowEmpty: true }),
  // Merge-only compatibility API; remove shows through removeShow so omitted entries are never dropped.
  saveConcerts: async (shows) => {
    if (!Array.isArray(shows)) return false;
    const result = await readModifyWriteList('shows', current => {
      const byId = new Map(current.map(show => [String(show.id), show]));
      shows.forEach(show => {
        if (show?.id != null) byId.set(String(show.id), show);
      });
      return [...byId.values()];
    });
    return Array.isArray(result);
  },

  // ── 예매(orders) ─────────────────────────────────────────────────────────
  loadOrders: async () => {
    try {
      const data = await readMainDoc();
      return Array.isArray(data?.orders) ? data.orders : [];
    } catch (e) {
      console.error("Firebase Load Orders Error:", e);
      return null;
    }
  },
  loadOrdersFromServer: async () => {
    try {
      const snapshot = await getDocFromServer(DOC_REF);
      const orders = snapshot.data()?.orders;
      return Array.isArray(orders) ? orders : [];
    } catch (e) {
      console.error("Firebase Load Orders From Server Error:", e);
      return null;
    }
  },
  subscribeOrders: (onOrders, onError) => onSnapshot(
    DOC_REF,
    { includeMetadataChanges: true },
    (snapshot) => {
      const orders = snapshot.data()?.orders;
      onOrders(Array.isArray(orders) ? orders : [], snapshot.metadata.fromCache);
    },
    onError
  ),
  // 서버 최신 예매 목록에 updater(list => nextList)를 적용해 저장한다. 관리자가 페이지를 열어 둔 사이
  // 들어온 새 예매가 관리자의 저장으로 사라지지 않도록, 화면의 목록을 그대로 쓰지 않는다.
  patchOrders: (updater, options) => readModifyWriteList('orders', updater, options),
  appendOrder: (order) => readModifyWriteList('orders', list => [...list, order]),
  appendOrderWithInventory: async (order) => {
    try {
      return await runTransaction(db, async (transaction) => {
        const snapshot = await transaction.get(DOC_REF);
        if (!snapshot.exists()) return { status: 'missing-show', orders: [] };
        const data = snapshot.data();
        // Firestore 문서가 존재하지만 orders 필드가 없거나 배열이 아닌 경우 — 비정상 데이터 구조로 판단하여 차단
        if (!data || !('orders' in data) || !Array.isArray(data.orders)) {
          console.error('[appendOrderWithInventory] orders 필드가 누락되었거나 배열이 아닙니다. 저장을 중단합니다.');
          return { status: 'invalid-orders' };
        }
        const orders = data.orders;
        const shows = Array.isArray(data.shows) ? data.shows : [];
        const show = shows.find(item => sameId(item.id, order.concertId));
        if (!show) return { status: 'missing-show', orders };

        // 공연 객체 필수 정보 무결성 검증 (제목, 일시, 장소)
        if (!String(show.title || '').trim() || !String(show.date || '').trim() || !String(show.location || '').trim()) {
          console.error('[appendOrderWithInventory] 공연 필수 정보(title, date, location)가 누락되었습니다.');
          return { status: 'invalid-show', orders };
        }

        // ── 뒤풀이 정원 검증 ─────────────────────────────────────────────
        // 공연에 뒤풀이 정원이 설정돼 있으면, 기존 뒤풀이 신청 인원 + 공연자 직접 참석을
        // 합쳐 정원을 넘는 접수를 서버에서 차단한다 (동시 신청 경쟁도 트랜잭션으로 안전).
        const afterPartyLimit = Math.floor(Number(show.afterPartyLimit) || 0);
        if (afterPartyLimit > 0 && order.isAfterParty && Number(order.afterPartyCount) > 0) {
          const afterPartyShowIds = new Set([...getRelatedShowIds(show), order.concertId].filter(Boolean).map(String));
          // 공연자 본인 예매 연결이 있으면 그 예매에서 1명을 빼, 관리 페이지의 중복 제거 집계와 맞춘다.
          const perfLinks = (show.afterPartyPerformerOrderIds && typeof show.afterPartyPerformerOrderIds === 'object') ? show.afterPartyPerformerOrderIds : {};
          const linkCountByOrder = {};
          Object.values(perfLinks).forEach(linkedOrderId => { if (linkedOrderId) linkCountByOrder[linkedOrderId] = (linkCountByOrder[linkedOrderId] || 0) + 1; });
          const used = orders.reduce((sum, existing) => {
            if (!afterPartyShowIds.has(String(existing.concertId)) || !existing.isAfterParty) return sum;
            const raw = Number(existing.afterPartyCount) || 0;
            return sum + Math.max(0, raw - (linkCountByOrder[existing.id] || 0));
          }, 0) + (Array.isArray(show.afterPartyPerformerIds) ? show.afterPartyPerformerIds.length : 0);
          if (used + Number(order.afterPartyCount) > afterPartyLimit) {
            return { status: 'afterparty-full', orders, remaining: Math.max(0, afterPartyLimit - used) };
          }
        }

        // ── 입력 검증 ──────────────────────────────────────────────────
        const tiers = Array.isArray(show.priceTiers) ? show.priceTiers : [];
        const tierIdSet = new Set(tiers.map(t => t.id));
        const lines = Array.isArray(order.priceBreakdown) && order.priceBreakdown.length > 0
          ? order.priceBreakdown
          : [{ tierId: order.tierId, label: order.priceTierLabel, qty: order.ticketCount }];
        const byLabel = new Map(tiers.filter(tier => tier.label).map(tier => [tier.label, tier.id]));

        // 수량 검증: 0 이하, 소수, NaN 거부
        for (const line of lines) {
          const q = Number(line.qty);
          if (!Number.isFinite(q) || q <= 0 || !Number.isInteger(q)) {
            return { status: 'invalid-qty', orders };
          }
        }

        // 티켓 등급 검증: tiered 공연에서 존재하지 않는 tierId 거부
        if (show.pricingMode === 'tiered' && tiers.length > 0) {
          for (const line of lines) {
            const tierId = line.tierId || (line.label ? byLabel.get(line.label) : null);
            if (tierId && !tierIdSet.has(tierId)) {
              return { status: 'invalid-tier', orders };
            }
          }
        }

        // ── 재고 검증 (수량 제한 구간) ─────────────────────────────────
        const limitedTiers = tiers.filter(tier => Number(tier.quantityLimit) > 0);
        if (show.pricingMode === 'tiered' && limitedTiers.length > 0) {
          const showIds = new Set([...getRelatedShowIds(show), order.concertId].filter(Boolean).map(String));
          const showOrders = orders
            .filter(existing => showIds.has(String(existing.concertId)))
            .map(existing => ({ ...existing, concertId: show.id }));
          const sold = countSoldByTier(showOrders, show.id, tiers);
          const requested = new Map();
          lines.forEach(line => {
            const tierId = line.tierId || (line.label ? byLabel.get(line.label) : null);
            if (tierId) requested.set(tierId, (requested.get(tierId) || 0) + (Number(line.qty) || 0));
          });
          const exceeded = limitedTiers.find(tier => (Number(sold[tier.id]) || 0) + (requested.get(tier.id) || 0) > Number(tier.quantityLimit));
          if (exceeded) return { status: 'sold-out', orders };
        }

        const nextOrders = [...orders, order];
        transaction.set(DOC_REF, { orders: nextOrders }, { merge: true });
        return { status: 'saved', orders: nextOrders };
      });
    } catch (error) {
      console.error('Firebase inventory order write error:', error);
      return null;
    }
  },
  // 전체 목록 교체. 복구 도구 전용.
  saveOrders: async (orders) => {
    try {
      if (!Array.isArray(orders)) return false;
      const sanitized = await stripEmptyOverwrites(clone({ orders }));
      if (!('orders' in sanitized)) return false;
      await setDoc(DOC_REF, sanitized, { merge: true });
      return true;
    } catch (e) {
      console.error("Firebase Save Orders Error:", e);
      return false;
    }
  },

  // ── 지출 증빙(영수증) 이미지 ──────────────────────────────────────────────
  // 메인 문서(1MiB 제한)에 넣지 않고 증빙 1건당 별도 문서(receipt_<키>)에 저장한다. 키는 보통 지출 id이며,
  // 사진 한 장에 여러 지출이 담긴 경우 여러 지출이 receiptRef로 같은 문서를 함께 가리킨다.
  // 장수 제한 없이 첨부할 수 있고, 메인 문서에는 "첨부됨" 표시(receipt: true)만 둔다.
  saveReceipt: async (receiptId, payload) => {
    try {
      await setDoc(doc(db, 'club_ledger', `receipt_${receiptId}`), { ...clone(payload), updatedAt: new Date().toISOString() });
      return true;
    } catch (e) {
      console.error('Firebase Save Receipt Error:', e);
      return false;
    }
  },
  loadReceipt: async (receiptId) => {
    try {
      const snap = await getDoc(doc(db, 'club_ledger', `receipt_${receiptId}`));
      return snap.exists() ? snap.data() : null;
    } catch (e) {
      console.error('Firebase Load Receipt Error:', e);
      return undefined;
    }
  },
  deleteReceipt: async (receiptId) => {
    try {
      await deleteDoc(doc(db, 'club_ledger', `receipt_${receiptId}`));
      return true;
    } catch (e) {
      console.error('Firebase Delete Receipt Error:', e);
      return false;
    }
  },

  // ── 설정(settings): 관리자 비밀번호 해시, 화면 컬럼 설정 등 기기와 무관하게 유지돼야 하는 값 ──
  loadSettings: async () => {
    try {
      const snap = await getDoc(SETTINGS_REF);
      return snap.exists() ? snap.data() : {};
    } catch (e) {
      console.error("Firebase Load Settings Error:", e);
      return undefined;
    }
  },
  saveSettings: async (patch) => {
    try {
      await setDoc(SETTINGS_REF, { ...clone(patch), updatedAt: new Date().toISOString() }, { merge: true });
      return true;
    } catch (e) {
      console.error("Firebase Save Settings Error:", e);
      return false;
    }
  },

  // ── 연간 예산: 연도별 별도 문서(budget_<연도>) ──
  // 반환: 저장된 예산 객체 | null(아직 없음) | undefined(읽기 실패 — "없음"과 구분해 빈 내용으로 덮어쓰지 않게 한다)
  loadBudget: async (year) => {
    try {
      const snap = await getDoc(doc(db, 'club_ledger', `budget_${year}`));
      return snap.exists() ? snap.data() : null;
    } catch (e) {
      console.error('Firebase Load Budget Error:', e);
      return undefined;
    }
  },
  saveBudget: async (year, budget) => {
    try {
      await setDoc(doc(db, 'club_ledger', `budget_${year}`), { ...clone(budget), year, updatedAt: new Date().toISOString() });
      return true;
    } catch (e) {
      console.error('Firebase Save Budget Error:', e);
      return false;
    }
  },
};
