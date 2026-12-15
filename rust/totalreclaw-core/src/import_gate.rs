//! Import plan gate (graphprotocol/totalreclaw#911).
//!
//! Import (ChatGPT / Claude / Gemini / Mem0 / MCP Memory) is a Pro feature on
//! the managed service. Every client that offers import asks this function
//! before it extracts or stores anything, so the rule is the same everywhere:
//!
//! - self-hosted server: allowed (`self_hosted`), no plans exist there;
//! - managed service, plan `pro`: allowed (`pro`);
//! - managed service, any other plan: blocked (`import_is_pro_only`);
//! - managed service, plan unknown (the billing check failed, or the relay
//!   sent an empty tier): blocked (`tier_unknown`). Fail closed: a Pro user
//!   retries once billing answers; a free user never imports by accident.
//!
//! The tier is compared after trimming and lowercasing. Only the exact value
//! `pro` passes. Clients turn the reason code into their own wording, because
//! the upgrade action differs per client (`totalreclaw_upgrade` tool vs the
//! `openclaw totalreclaw upgrade` command).
//!
//! The relay does not enforce this; the monthly write quota already caps what
//! a free account can write. Parity fixture:
//! `tests/parity/fixtures/import-gate-v1.json`.

use serde::Serialize;

/// Why an import was allowed or blocked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportGateReason {
    /// Self-hosted server: no plans, import always allowed.
    SelfHosted,
    /// Managed service, Pro plan.
    Pro,
    /// Managed service, a plan other than Pro.
    ImportIsProOnly,
    /// Managed service, the plan could not be determined.
    TierUnknown,
}

impl ImportGateReason {
    /// Stable wire string.
    pub fn as_str(self) -> &'static str {
        match self {
            ImportGateReason::SelfHosted => "self_hosted",
            ImportGateReason::Pro => "pro",
            ImportGateReason::ImportIsProOnly => "import_is_pro_only",
            ImportGateReason::TierUnknown => "tier_unknown",
        }
    }
}

/// Outcome of [`import_tier_gate`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportGateDecision {
    /// `true` when the import may start.
    pub allowed: bool,
    /// Why.
    pub reason: ImportGateReason,
    /// The normalized tier, set only for `import_is_pro_only`.
    pub tier: Option<String>,
}

impl ImportGateDecision {
    /// Canonical JSON, byte-identical across the WASM and PyO3 bindings:
    /// `{"allowed":true,"reason":"pro"}` or
    /// `{"allowed":false,"reason":"import_is_pro_only","tier":"free"}`.
    pub fn to_json(&self) -> String {
        #[derive(Serialize)]
        struct Wire<'a> {
            allowed: bool,
            reason: &'static str,
            #[serde(skip_serializing_if = "Option::is_none")]
            tier: Option<&'a str>,
        }
        serde_json::to_string(&Wire {
            allowed: self.allowed,
            reason: self.reason.as_str(),
            tier: self.tier.as_deref(),
        })
        .expect("import gate wire struct always serializes")
    }
}

/// Decide whether an import may start.
///
/// `managed`: `true` on the managed service, `false` on a self-hosted server.
/// `tier`: the `tier` field of the relay's `/v1/billing/status`, or `None`
/// when the billing check failed.
pub fn import_tier_gate(managed: bool, tier: Option<&str>) -> ImportGateDecision {
    if !managed {
        return ImportGateDecision { allowed: true, reason: ImportGateReason::SelfHosted, tier: None };
    }
    let normalized = tier.map(|t| t.trim().to_lowercase()).filter(|t| !t.is_empty());
    match normalized {
        None => ImportGateDecision { allowed: false, reason: ImportGateReason::TierUnknown, tier: None },
        Some(t) if t == "pro" => ImportGateDecision { allowed: true, reason: ImportGateReason::Pro, tier: None },
        Some(t) => ImportGateDecision { allowed: false, reason: ImportGateReason::ImportIsProOnly, tier: Some(t) },
    }
}

// ---------------------------------------------------------------------------
// WASM binding
// ---------------------------------------------------------------------------

#[cfg(feature = "wasm")]
mod wasm_bindings {
    use wasm_bindgen::prelude::*;

    /// Import plan gate. `tier` is the relay's billing tier, or
    /// `null`/`undefined` when the billing check failed. Returns the canonical
    /// decision JSON (see `ImportGateDecision::to_json`).
    #[wasm_bindgen(js_name = "importTierGate")]
    pub fn wasm_import_tier_gate(managed: bool, tier: Option<String>) -> String {
        super::import_tier_gate(managed, tier.as_deref()).to_json()
    }
}

// ---------------------------------------------------------------------------
// PyO3 binding
// ---------------------------------------------------------------------------

/// PyO3 binding: import plan gate.
///
/// Args:
///     managed: True on the managed service, False on a self-hosted server.
///     tier: the relay's billing tier, or None when the billing check failed.
///
/// Returns:
///     Canonical decision JSON string.
#[cfg(feature = "python")]
#[pyo3::prelude::pyfunction]
#[pyo3(name = "import_tier_gate", signature = (managed, tier=None))]
fn py_import_tier_gate(managed: bool, tier: Option<&str>) -> String {
    import_tier_gate(managed, tier).to_json()
}

/// Register the PyO3 functions of this module.
#[cfg(feature = "python")]
pub fn register_python_functions(m: &pyo3::prelude::Bound<'_, pyo3::prelude::PyModule>) -> pyo3::PyResult<()> {
    use pyo3::prelude::*;
    m.add_function(pyo3::wrap_pyfunction!(py_import_tier_gate, m)?)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    struct Fixture {
        version: u32,
        cases: Vec<Case>,
    }

    #[derive(serde::Deserialize)]
    struct Case {
        name: String,
        managed: bool,
        tier: Option<String>,
        expected: String,
    }

    #[test]
    fn matches_parity_fixture() {
        let fx: Fixture = serde_json::from_str(include_str!(
            "../../../tests/parity/fixtures/import-gate-v1.json"
        ))
        .expect("import-gate-v1.json parses");
        assert_eq!(fx.version, 1);
        assert!(!fx.cases.is_empty());
        for c in &fx.cases {
            assert_eq!(
                import_tier_gate(c.managed, c.tier.as_deref()).to_json(),
                c.expected,
                "case {:?}",
                c.name
            );
        }
    }

    #[test]
    fn only_pro_is_allowed_on_managed() {
        assert!(import_tier_gate(true, Some("pro")).allowed);
        for t in ["free", "trial", "pro2", "pro tier", ""] {
            assert!(!import_tier_gate(true, Some(t)).allowed, "tier {t:?}");
        }
        assert!(!import_tier_gate(true, None).allowed);
    }

    #[test]
    fn self_hosted_always_allowed() {
        for t in [None, Some("free"), Some("pro"), Some("")] {
            let d = import_tier_gate(false, t);
            assert!(d.allowed);
            assert_eq!(d.reason, ImportGateReason::SelfHosted);
        }
    }
}
