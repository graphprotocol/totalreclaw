/**
 * The embedding library (onnxruntime) sends usage reports unless this is set
 * before it loads: import this before anything that loads it. transformers.js
 * also sets it to 1 itself, whatever was there. The library reads it on the main
 * thread's environment only: set in a worker thread it has no effect.
 */
if (!process.env.ORT_DISABLE_TELEMETRY) process.env.ORT_DISABLE_TELEMETRY = '1';
