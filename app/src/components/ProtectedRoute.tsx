import { Navigate } from "react-router-dom";
import { useCrypto } from "../contexts/CryptoContext";
import { ReactNode } from "react";

export function ProtectedRoute({ children }: { children: ReactNode }) {
  const { status } = useCrypto();
  if (status === "loading") return null;
  // Both "no-vault" (no local VaultRecord) and "locked" (a record exists but
  // needs a passkey assertion) land on /unlock, as App.tsx's top-level redirect
  // does. A session can become "no-vault" mid-visit on a protected route (storage
  // cleared, forgetDevice()); /unlock offers create or phrase entry.
  if (status === "no-vault" || status === "locked") return <Navigate to="/unlock" replace />;
  return <>{children}</>;
}
