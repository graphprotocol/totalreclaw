import { lazy, Suspense } from "react";
import { Routes, Route, Navigate, useLocation } from "react-router-dom";
import { ProtectedRoute } from "./components/ProtectedRoute";
import { BootstrapPage } from "./pages/BootstrapPage";
import { UnlockPage } from "./pages/UnlockPage";
import { MemoryPage } from "./pages/MemoryPage";
import { SessionDetailPage } from "./pages/SessionDetailPage";
import { ReviewPage } from "./pages/ReviewPage";
import { SettingsPage } from "./pages/SettingsPage";
import { useCrypto } from "./contexts/CryptoContext";

// Lazy: keeps the reactflow graph engine out of the initial bundle.
const LineagePage = lazy(() =>
  import("./pages/LineagePage").then((m) => ({ default: m.LineagePage })),
);

// Only a staging build has the connect page. With the flag off the bundler drops
// the import, and with it the whole page (src/connectBuild.test.ts).
const ConnectPage = __CONNECT_PAGE__
  ? lazy(() => import("./pages/ConnectPage").then((m) => ({ default: m.ConnectPage })))
  : null;

export function App() {
  const { status } = useCrypto();
  const { pathname } = useLocation();

  // Before the vault's states: this page reads the saved vault itself.
  if (ConnectPage && pathname.replace(/\/+$/, "") === "/connect") {
    return (
      <Suspense fallback={<div className="min-h-screen bg-warm-white" />}>
        <ConnectPage />
      </Suspense>
    );
  }

  if (status === "loading") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-warm-white">
        <div className="text-sm text-ink-muted">Opening your vault…</div>
      </div>
    );
  }

  // A device with NO local VaultRecord routes to /unlock, not /bootstrap.
  // /unlock shows the front door there: "Create a vault" (primary, goes to
  // /bootstrap with intent "create") and "I already have one" (the recovery
  // path: recovery phrase entry).
  // `/bootstrap` is otherwise only reached by a deep link.
  const home = status === "unlocked" ? "/memory" : "/unlock";

  return (
    <Routes>
      <Route
        path="/bootstrap"
        element={
          // Only a device with no vault creates or imports one here. A locked
          // device would end up with two; its own phrase entry is on /unlock.
          status === "no-vault" ? <BootstrapPage /> : <Navigate to={home} replace />
        }
      />
      <Route
        path="/unlock"
        element={status === "unlocked" ? <Navigate to="/memory" replace /> : <UnlockPage />}
      />
      <Route
        path="/memory"
        element={
          <ProtectedRoute>
            <MemoryPage />
          </ProtectedRoute>
        }
      />
      <Route
        path="/memory/session/:slug"
        element={
          <ProtectedRoute>
            <SessionDetailPage />
          </ProtectedRoute>
        }
      />
      <Route
        path="/review"
        element={
          <ProtectedRoute>
            <ReviewPage />
          </ProtectedRoute>
        }
      />
      <Route
        path="/lineage/:id"
        element={
          <ProtectedRoute>
            <Suspense
              fallback={
                <div className="flex min-h-screen items-center justify-center bg-warm-white">
                  <div className="text-sm text-ink-muted">Loading lineage…</div>
                </div>
              }
            >
              <LineagePage />
            </Suspense>
          </ProtectedRoute>
        }
      />
      <Route
        path="/settings"
        element={
          <ProtectedRoute>
            <SettingsPage />
          </ProtectedRoute>
        }
      />
      <Route path="/" element={<Navigate to={home} replace />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
