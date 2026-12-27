//! `bind_store` PyO3 bindings (split out of the former monolithic python.rs).
//!
//! Shared imports + helpers (`to_pyerr`, `bytes_to_array32`) come from the
//! parent module via `use super::*;`. Registered in `super`'s `#[pymodule]`.

use super::*;

// ---------------------------------------------------------------------------
// Store pipeline (pure computation, no I/O)
// ---------------------------------------------------------------------------

/// On-chain decayScore for every LIVE fact (always 1.0; #789).
///
/// 0 = tombstone, 1.0 = live; carries no importance. Never use for tombstones.
#[pyfunction]
#[pyo3(name = "live_decay_score")]
pub(crate) fn py_live_decay_score() -> f64 {
    store::live_decay_score()
}

/// Build ABI-encoded calldata for a single prepared fact.
///
/// Args:
///     prepared_json: JSON string of a PreparedFact.
///
/// Returns:
///     bytes (ABI-encoded calldata).
#[cfg(feature = "managed")]
#[pyfunction]
#[pyo3(name = "build_single_calldata_from_prepared")]
pub(crate) fn py_build_single_calldata_from_prepared<'py>(
    py: Python<'py>,
    prepared_json: &pyo3::Bound<'_, pyo3::types::PyString>,
) -> PyResult<Bound<'py, PyBytes>> {
    let prepared_json = crate::python::input(prepared_json)?;
    let prepared: store::PreparedFact = serde_json::from_str(prepared_json)
        .map_err(|e| PyValueError::new_err(format!("Invalid PreparedFact JSON: {}", crate::forget_guard::json_place(&e))))?;
    let calldata = store::build_single_calldata(&prepared);
    Ok(PyBytes::new(py, &calldata))
}

/// Build ABI-encoded calldata for a batch of prepared facts.
///
/// Args:
///     prepared_array_json: JSON array of PreparedFact objects.
///
/// Returns:
///     bytes (ABI-encoded calldata).
#[cfg(feature = "managed")]
#[pyfunction]
#[pyo3(name = "build_batch_calldata_from_prepared")]
pub(crate) fn py_build_batch_calldata_from_prepared<'py>(
    py: Python<'py>,
    prepared_array_json: &pyo3::Bound<'_, pyo3::types::PyString>,
) -> PyResult<Bound<'py, PyBytes>> {
    let prepared_array_json = crate::python::input(prepared_array_json)?;
    let prepared: Vec<store::PreparedFact> = serde_json::from_str(prepared_array_json)
        .map_err(|e| PyValueError::new_err(format!("Invalid PreparedFact array JSON: {}", crate::forget_guard::json_place(&e))))?;
    let calldata =
        store::build_batch_calldata(&prepared).map_err(|e| PyValueError::new_err(e.to_string()))?;
    Ok(PyBytes::new(py, &calldata))
}

