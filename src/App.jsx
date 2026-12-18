import { lazy, Suspense } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useParams, useNavigate, useLocation } from 'react-router-dom';
import { AppProvider } from './context/AppContext';
import { AuthProvider } from './context/AuthContext';
import Layout from './components/Layout';
import RequireAdmin from './components/RequireAdmin';
import { TABS } from './utils/navigation';
import './App.css';
import './loading.css';

// 라우트별 코드 스플리팅: 공유 링크로 열리는 /form, /events 같은 공개 페이지가
// 회원/거래/곡 관리 등 전체 앱 코드를 다 받을 필요 없게 각 페이지를 필요할 때만 로드한다.
const DashboardPage = lazy(() => import('./pages/DashboardPage'));
const MemberDuesPage = lazy(() => import('./pages/MemberDuesPage'));
const MembersPage = lazy(() => import('./pages/MembersPage'));
const TransactionPage = lazy(() => import('./pages/TransactionPage'));
const AnalyticsPage = lazy(() => import('./pages/AnalyticsPage'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));
const BudgetPage = lazy(() => import('./pages/BudgetPage'));
const CalendarPage = lazy(() => import('./pages/CalendarPage'));
const PerformancePage = lazy(() => import('./pages/PerformancePage'));
const ReservationManagementPage = lazy(() => import('./pages/ReservationManagementPage'));
const TicketOrderForm = lazy(() => import('./pages/TicketOrderForm'));
const RecoveryPage = lazy(() => import('./pages/RecoveryPage'));

function PageLoadingFallback() {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '60vh' }}>
      <div className="loading-spinner" style={{ width: 40, height: 40, borderWidth: 4 }} />
    </div>
  );
}

function TransactionPageWrapper() {
  return <TransactionPage />;
}

function TicketOrderFormWrapper() {
  const { showId } = useParams();
  return <TicketOrderForm showId={showId} />;
}

function DashboardPageWrapper() {
  const navigate = useNavigate();
  const setTab = (tabId) => {
    const tab = TABS.find(t => t.id === tabId);
    if (tab) navigate(tab.path);
  };
  return <DashboardPage setTab={setTab} />;
}

// 예전 관리 주소(/members 등)로 들어오면 /admin 아래의 같은 화면으로 옮겨 준다 (즐겨찾기 호환).
function LegacyAdminRedirect() {
  const location = useLocation();
  return <Navigate to={`/admin${location.pathname}${location.search}`} replace />;
}

// 첫 주소(/)와 없는 주소: 관객이 예매 링크를 줄여 쳐서 들어오는 곳이라 관리 화면 대신 안내만 보여 준다.
function PublicLandingPage() {
  return (
    <div style={{ minHeight: '100dvh', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10, padding: 24, background: '#f8fafc', textAlign: 'center' }}>
      <h1 style={{ margin: 0, fontSize: 26, fontWeight: 900, letterSpacing: '-0.5px', color: '#0f172a' }}>LUMIQUE</h1>
      <p style={{ margin: 0, fontSize: 15, fontWeight: 600, color: '#334155', lineHeight: 1.6 }}>공연 예매는 안내받은 예매 링크로 접속해 주세요.</p>
      <p style={{ margin: 0, fontSize: 13, color: '#94a3b8', lineHeight: 1.6 }}>링크 주소가 중간에 잘리지 않았는지 확인해 주세요.</p>
      <a href="/admin" style={{ marginTop: 28, fontSize: 12, color: '#cbd5e1', textDecoration: 'none' }}>관리자</a>
    </div>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <Suspense fallback={<PageLoadingFallback />}>
          <Routes>
            {/* 레이아웃 없이 독립적으로 렌더링되는 페이지들. 전체 회원/거래/곡 데이터를
                불러오는 AppProvider 없이 필요한 데이터만 직접 불러와 가볍게 렌더링한다.
                특히 /form, /events는 불특정 다수에게 공유되는 공개 페이지라 중요하다. */}
            <Route path="/reservations" element={<ReservationManagementPage />} />
            <Route path="/manage/:id" element={<ReservationManagementPage />} />
            <Route path="/form/:showId" element={<TicketOrderFormWrapper />} />
            <Route path="/events/:showId" element={<TicketOrderFormWrapper />} />
            {/* 다른 기기 브라우저에 남은 공연 사본을 서버로 되살리는 복구 페이지 (AppProvider 바깥) */}
            <Route path="/recover" element={<RequireAdmin><RecoveryPage /></RequireAdmin>} />

            {/* Layout이 적용되는 메인 앱 라우트 (여기서만 AppProvider로 전체 상태를 로드).
                관리 화면은 모두 /admin 아래에 있고, 로그인해야 열린다. 티켓 관리(/reservations, /manage)와
                공개 예매 페이지(/form, /events)만 그 밖에 있다.
                RequireAdmin이 AppProvider 바깥에 있어 로그인 전에는 회원·회계 데이터도 불러오지 않는다. */}
            <Route path="/admin/*" element={
              <RequireAdmin>
              <AppProvider>
                <Layout>
                  <Routes>
                    <Route index element={<DashboardPageWrapper />} />
                    <Route path="members" element={<MembersPage initialView="회원 목록" />} />
                    <Route path="concerts" element={<PerformancePage />} />
                    <Route path="concerts/:id" element={<PerformancePage />} />
                    <Route path="calendar" element={<CalendarPage />} />
                    <Route path="calendar/detail/:id" element={<CalendarPage />} />
                    <Route path="dues" element={<MemberDuesPage />} />
                    <Route path="ledger" element={<TransactionPageWrapper />} />
                    <Route path="analytics" element={<AnalyticsPage />} />
                    <Route path="budget" element={<BudgetPage />} />
                    <Route path="settings" element={<SettingsPage />} />
                    <Route path="*" element={<DashboardPageWrapper />} />
                  </Routes>
                </Layout>
              </AppProvider>
              </RequireAdmin>
            } />

            {/* 예전 관리 주소는 /admin 아래로 넘기고, 첫 주소와 그 밖의 주소는 공개 안내 화면으로 보낸다 */}
            {['members', 'concerts', 'concerts/:id', 'calendar', 'calendar/detail/:id', 'dues', 'ledger', 'analytics', 'settings'].map(path => (
              <Route key={path} path={`/${path}`} element={<LegacyAdminRedirect />} />
            ))}
            <Route path="*" element={<PublicLandingPage />} />
          </Routes>
        </Suspense>
      </AuthProvider>
    </BrowserRouter>
  );
}
