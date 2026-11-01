use std::{env, path::PathBuf};

use anyhow::{Context, Result};
use rmcp::{
    ErrorData, ServerHandler, ServiceExt,
    handler::server::{router::tool::ToolRouter, wrapper::Parameters},
    model::{ServerCapabilities, ServerConfig},
    schemars, serde, tool, tool_handler, tool_router,
};
use termarc_storage::Store;

#[derive(serde::Deserialize, schemars::JsonSchema)]
struct HostPolicyArgs {
    host_id: String,
}

#[derive(Clone)]
struct Phase0Server {
    tool_router: ToolRouter<Self>,
    store: Store,
}

impl Phase0Server {
    fn new(store: Store) -> Self {
        Self {
            tool_router: Self::tool_router(),
            store,
        }
    }
}

#[tool_router]
impl Phase0Server {
    #[tool(
        name = "termarc_phase0_read_shared_config",
        description = "Phase 0 only: read fixture host metadata from the shared SQLite database"
    )]
    async fn read_shared_config(&self) -> Result<String, ErrorData> {
        let hosts =
            self.store.list_hosts().await.map_err(|_| {
                ErrorData::internal_error("shared configuration is unavailable", None)
            })?;
        serde_json::to_string(&hosts).map_err(|_| {
            ErrorData::internal_error("shared configuration could not be encoded", None)
        })
    }

    #[tool(
        name = "termarc_phase0_audit_count",
        description = "Phase 0 only: count audit probe rows in the shared SQLite database"
    )]
    async fn audit_count(&self) -> Result<String, ErrorData> {
        let count = self
            .store
            .count_probe_events()
            .await
            .map_err(|_| ErrorData::internal_error("audit store is unavailable", None))?;
        Ok(count.to_string())
    }

    #[tool(
        name = "termarc_phase0_check_host_policy",
        description = "Phase 0 only: read the current MCP host allow switch without caching"
    )]
    async fn check_host_policy(
        &self,
        Parameters(HostPolicyArgs { host_id }): Parameters<HostPolicyArgs>,
    ) -> Result<String, ErrorData> {
        let enabled = self
            .store
            .list_mcp_host_policies()
            .await
            .map_err(|_| ErrorData::internal_error("host policy is unavailable", None))?
            .into_iter()
            .find(|policy| policy.id == host_id)
            .is_some_and(|policy| policy.enabled);
        Ok(if enabled { "enabled" } else { "disabled" }.to_owned())
    }
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for Phase0Server {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_instructions("LiteShell Phase 0 shared SQLite validation process")
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let database = env::var_os("TERMARC_PHASE0_DB_PATH")
        .map(PathBuf::from)
        .context("TERMARC_PHASE0_DB_PATH must point to the temporary test database")?;
    let store = Store::open_read_only(database).await?;
    let server = Phase0Server::new(store)
        .serve(rmcp::transport::stdio())
        .await?;
    server.waiting().await?;
    Ok(())
}
