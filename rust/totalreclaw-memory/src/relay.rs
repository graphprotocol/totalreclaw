//! Relay HTTP client for the TotalReclaw managed service.
//!
//! All communication with the relay server at `api.totalreclaw.xyz`.
//! Proxies bundler (JSON-RPC) and subgraph (GraphQL) requests.

use serde::{Deserialize, Serialize};

use crate::{Error, Result};

/// Client identifier sent on every relay request (`X-TotalReclaw-Client`).
///
/// Per the CLAUDE.md feature matrix, the ZeroClaw Rust client reports as
/// `rust-client:zeroclaw`. This constant is the single source of truth for
/// both the GraphQL/HTTP client and the native UserOp bundler submitter.
pub(crate) const RELAY_CLIENT_ID: &str = "rust-client:zeroclaw";

/// Build the standard relay request headers shared by the HTTP/GraphQL client
/// and the native UserOp submitter in [`crate::userop`].
///
/// `Authorization` and `X-Wallet-Address` are only inserted when non-empty;
/// `is_test` adds the `X-TotalReclaw-Test` marker.
pub(crate) fn build_relay_headers(
    auth_key_hex: &str,
    wallet_address: &str,
    is_test: bool,
) -> reqwest::header::HeaderMap {
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert("X-TotalReclaw-Client", RELAY_CLIENT_ID.parse().unwrap());
    if !auth_key_hex.is_empty() {
        headers.insert(
            "Authorization",
            format!("Bearer {}", auth_key_hex).parse().unwrap(),
        );
    }
    if !wallet_address.is_empty() {
        headers.insert("X-Wallet-Address", wallet_address.parse().unwrap());
    }
    if is_test {
        headers.insert("X-TotalReclaw-Test", "true".parse().unwrap());
    }
    headers
}

/// Invalidate the billing cache and build the canonical quota-exceeded error.
///
/// Call from any relay path that observes an HTTP 403 so cache invalidation is
/// applied consistently across read (GraphQL), write (bundler), billing, and
/// checkout requests.
pub(crate) fn quota_exceeded(server_text: &str) -> Error {
    crate::billing::invalidate_cache();
    Error::QuotaExceeded(format!(
        "Quota exceeded (403). Billing cache invalidated. Upgrade to Pro for a higher monthly limit. Server: {}",
        server_text
    ))
}

/// Relay client for TotalReclaw managed service.
#[derive(Clone)]
pub struct RelayClient {
    client: reqwest::Client,
    relay_url: String,
    auth_key_hex: String,
    wallet_address: String,
    is_test: bool,
    chain_id: u64,
}

/// Response from POST /v1/register.
#[derive(Deserialize)]
pub struct RegisterResponse {
    pub success: bool,
    pub user_id: Option<String>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
}

/// Response from POST /v1/addresses/resolve.
#[derive(Deserialize)]
pub struct ResolveResponse {
    pub address: Option<String>,
    pub error: Option<String>,
}

/// A raw GraphQL response wrapper.
#[derive(Deserialize)]
pub struct GraphQLResponse<T> {
    pub data: Option<T>,
    pub errors: Option<Vec<serde_json::Value>>,
}

/// Billing status response.
#[derive(Deserialize)]
pub struct BillingStatus {
    pub tier: Option<String>,
    /// The relay sends `free_writes_used` (the field predates tiering and
    /// counts every tier); `facts_used` is kept as the canonical name.
    #[serde(alias = "free_writes_used")]
    pub facts_used: Option<u64>,
    /// The relay sends `free_writes_limit` (the cap for the CURRENT tier,
    /// sourced from Stripe via `tiers.write_quota`).
    #[serde(alias = "free_writes_limit")]
    pub facts_limit: Option<u64>,
    pub features: Option<serde_json::Value>,
}

/// Configuration for the relay client.
#[derive(Clone)]
pub struct RelayConfig {
    pub relay_url: String,
    pub auth_key_hex: String,
    pub wallet_address: String,
    pub is_test: bool,
    pub chain_id: u64,
}

/// Leaves out the auth key.
impl std::fmt::Debug for RelayConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayConfig")
            .field("relay_url", &self.relay_url)
            .field("wallet_address", &self.wallet_address)
            .field("is_test", &self.is_test)
            .field("chain_id", &self.chain_id)
            .finish_non_exhaustive()
    }
}

impl Default for RelayConfig {
    fn default() -> Self {
        Self {
            relay_url: String::new(),
            auth_key_hex: String::new(),
            wallet_address: String::new(),
            is_test: false,
            chain_id: 84532, // Base Sepolia (free tier default)
        }
    }
}

impl RelayClient {
    /// Create a new relay client.
    pub fn new(config: RelayConfig) -> Self {
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .unwrap_or_default();

        Self {
            client,
            relay_url: config.relay_url.trim_end_matches('/').to_string(),
            auth_key_hex: config.auth_key_hex,
            wallet_address: config.wallet_address,
            is_test: config.is_test,
            chain_id: config.chain_id,
        }
    }

    /// Common headers for all relay requests.
    fn headers(&self) -> reqwest::header::HeaderMap {
        build_relay_headers(&self.auth_key_hex, &self.wallet_address, self.is_test)
    }

    /// Register with the relay server. Idempotent.
    pub async fn register(&self, auth_key_hash: &str, salt_hex: &str) -> Result<String> {
        #[derive(Serialize)]
        struct Body<'a> {
            auth_key_hash: &'a str,
            salt: &'a str,
        }

        let resp = self
            .client
            .post(format!("{}/v1/register", self.relay_url))
            .headers(self.headers())
            .json(&Body {
                auth_key_hash,
                salt: salt_hex,
            })
            .send()
            .await
            .map_err(|e| Error::Http(e.to_string()))?;

        let body: RegisterResponse = resp
            .json()
            .await
            .map_err(|e| Error::Http(e.to_string()))?;

        if body.success {
            Ok(body.user_id.unwrap_or_default())
        } else {
            Err(Error::Http(
                body.error_message
                    .unwrap_or_else(|| "Registration failed".into()),
            ))
        }
    }

    /// Resolve Smart Account address from the relay.
    pub async fn resolve_address(&self, auth_key_hex: &str) -> Result<String> {
        #[derive(Serialize)]
        struct Body<'a> {
            auth_key: &'a str,
        }

        let resp = self
            .client
            .post(format!("{}/v1/addresses/resolve", self.relay_url))
            .headers(self.headers())
            .json(&Body {
                auth_key: auth_key_hex,
            })
            .send()
            .await
            .map_err(|e| Error::Http(e.to_string()))?;

        let body: ResolveResponse = resp
            .json()
            .await
            .map_err(|e| Error::Http(e.to_string()))?;

        body.address
            .ok_or_else(|| Error::Http(body.error.unwrap_or_else(|| "No address returned".into())))
    }

    /// Execute a GraphQL query against the subgraph via relay proxy.
    pub async fn graphql<T: for<'de> Deserialize<'de>>(
        &self,
        query: &str,
        variables: serde_json::Value,
    ) -> Result<T> {
        let resp = self
            .client
            .post(format!("{}/v1/subgraph", self.relay_url))
            .headers(self.headers())
            .json(&serde_json::json!({
                "query": query,
                "variables": variables,
            }))
            .send()
            .await
            .map_err(|e| Error::Http(e.to_string()))?;

        if resp.status().as_u16() == 403 {
            // Quota exceeded — invalidate billing cache and return specific error
            let text = resp.text().await.unwrap_or_default();
            return Err(quota_exceeded(&text));
        }

        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(Error::Http(format!("GraphQL HTTP {}: {}", status, text)));
        }

        let gql: GraphQLResponse<T> = resp
            .json()
            .await
            .map_err(|e| Error::Http(format!("GraphQL parse error: {}", e)))?;

        gql.data
            .ok_or_else(|| Error::Http("GraphQL returned no data".into()))
    }

    /// Submit a single protobuf payload as a native UserOp.
    pub async fn submit_fact_native(
        &self,
        protobuf_payload: &[u8],
        private_key: &[u8; 32],
    ) -> Result<crate::userop::SubmitResult> {
        let calldata = crate::userop::encode_single_call(protobuf_payload);
        crate::userop::submit_userop(
            &calldata,
            &self.wallet_address,
            private_key,
            &self.relay_url,
            &self.auth_key_hex,
            self.chain_id,
            self.is_test,
        )
        .await
    }

    /// Submit multiple protobuf payloads as a single batched UserOp.
    pub async fn submit_fact_batch_native(
        &self,
        protobuf_payloads: &[Vec<u8>],
        private_key: &[u8; 32],
    ) -> Result<crate::userop::SubmitResult> {
        let calldata = crate::userop::encode_batch_call(protobuf_payloads)?;
        crate::userop::submit_userop(
            &calldata,
            &self.wallet_address,
            private_key,
            &self.relay_url,
            &self.auth_key_hex,
            self.chain_id,
            self.is_test,
        )
        .await
    }

    /// Submit a protobuf payload via the bundler proxy (legacy, non-native).
    pub async fn submit_protobuf(&self, payload: &[u8]) -> Result<SubmitResult> {
        let payload_hex = hex::encode(payload);

        let resp = self
            .client
            .post(format!("{}/v1/bundler", self.relay_url))
            .headers(self.headers())
            .json(&serde_json::json!({
                "jsonrpc": "2.0",
                "method": "eth_sendUserOperation",
                "params": [{
                    "callData": format!("0x{}", payload_hex),
                }],
                "id": 1,
            }))
            .send()
            .await
            .map_err(|e| Error::Http(e.to_string()))?;

        if resp.status().as_u16() == 403 {
            let text = resp.text().await.unwrap_or_default();
            return Err(quota_exceeded(&text));
        }

        let body: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| Error::Http(e.to_string()))?;

        Ok(SubmitResult {
            tx_hash: body["result"]["txHash"]
                .as_str()
                .unwrap_or("")
                .to_string(),
            user_op_hash: body["result"]["userOpHash"]
                .as_str()
                .unwrap_or("")
                .to_string(),
            success: body["result"]["success"].as_bool().unwrap_or(false),
        })
    }

    /// Health check against the relay.
    pub async fn health_check(&self) -> Result<bool> {
        let resp = self
            .client
            .get(format!("{}/health", self.relay_url))
            .send()
            .await
            .map_err(|e| Error::Http(e.to_string()))?;

        Ok(resp.status().is_success())
    }

    /// Get billing status.
    pub async fn billing_status(&self) -> Result<BillingStatus> {
        let resp = self
            .client
            .get(format!(
                "{}/v1/billing/status?wallet_address={}",
                self.relay_url, self.wallet_address
            ))
            .headers(self.headers())
            .send()
            .await
            .map_err(|e| Error::Http(e.to_string()))?;

        if resp.status().as_u16() == 403 {
            let text = resp.text().await.unwrap_or_default();
            return Err(quota_exceeded(&text));
        }

        resp.json()
            .await
            .map_err(|e| Error::Http(e.to_string()))
    }

    /// Create a Stripe checkout session for upgrading to Pro.
    pub async fn create_checkout(&self) -> Result<String> {
        let resp = self
            .client
            .post(format!("{}/v1/billing/checkout", self.relay_url))
            .headers(self.headers())
            .json(&serde_json::json!({
                "wallet_address": self.wallet_address,
                "tier": "pro",
            }))
            .send()
            .await
            .map_err(|e| Error::Http(e.to_string()))?;

        if resp.status().as_u16() == 403 {
            let text = resp.text().await.unwrap_or_default();
            return Err(quota_exceeded(&text));
        }

        let body: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| Error::Http(e.to_string()))?;

        body["checkout_url"]
            .as_str()
            .map(|s| s.to_string())
            .ok_or_else(|| Error::Http("No checkout_url in response".into()))
    }

    /// Get the relay URL.
    pub fn relay_url(&self) -> &str {
        &self.relay_url
    }

    /// Get the wallet address.
    pub fn wallet_address(&self) -> &str {
        &self.wallet_address
    }

    /// Get the auth key hex.
    pub fn auth_key_hex(&self) -> &str {
        &self.auth_key_hex
    }

    /// Whether this is a test client.
    pub fn is_test(&self) -> bool {
        self.is_test
    }

    /// Get the chain ID.
    pub fn chain_id(&self) -> u64 {
        self.chain_id
    }

    /// Set the chain ID (used for Pro tier auto-detection).
    pub fn set_chain_id(&mut self, chain_id: u64) {
        self.chain_id = chain_id;
    }
}

/// Result of submitting a UserOp.
#[derive(Debug)]
pub struct SubmitResult {
    pub tx_hash: String,
    pub user_op_hash: String,
    pub success: bool,
}

#[cfg(test)]
mod debug_output_tests {
    use super::RelayConfig;

    #[test]
    fn debug_of_the_relay_config_hides_the_auth_key() {
        let config = RelayConfig {
            auth_key_hex: "a1b2c3d4".repeat(8),
            wallet_address: "0xabc".into(),
            ..RelayConfig::default()
        };
        for text in [format!("{config:?}"), format!("{config:#?}")] {
            assert!(!text.contains("a1b2c3d4"), "{text}");
            assert!(text.contains("0xabc"), "{text}");
        }
    }
}
