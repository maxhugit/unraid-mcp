import json
import time
from pathlib import Path

import httpx
from fastmcp import Client
from fastmcp.server.auth.oidc_proxy import OIDCProxy
from fastmcp.server.providers.proxy import FastMCPProxy


cfg = json.loads(Path("/run/config/gateway.json").read_text())


def create_auth():
    return OIDCProxy(
        config_url=cfg["discovery_url"],
        client_id=cfg["client_id"],
        client_secret=cfg["client_secret"],
        base_url=cfg["base_url"],
        required_scopes=cfg.get("required_scopes", ["openid", "offline_access"]),
        jwt_signing_key=cfg["signing_key"],
        allowed_client_redirect_uris=cfg["allowed_client_redirect_uris"],
        require_authorization_consent=True,
        # ChatGPT and Codex publish short-lived CIMD/JWKS URLs. They can disappear
        # between authorization and the token exchange, making private_key_jwt
        # authentication fail with a 401. DCR + PKCE avoids that external lookup
        # while keeping redirect URIs restricted by the allow-list above.
        enable_cimd=False,
    )


def wait_for_auth():
    delay = 2
    while True:
        try:
            return create_auth()
        except httpx.HTTPStatusError as exc:
            status = exc.response.status_code
            if status not in (408, 429) and status < 500:
                raise
            reason = f"HTTP {status}"
        except (httpx.TransportError, json.JSONDecodeError) as exc:
            reason = type(exc).__name__
        print(f"OIDC unavailable ({reason}), retry in {delay}s", flush=True)
        time.sleep(delay)
        delay = min(delay * 2, 30)


def client_factory():
    return Client(cfg["backend_url"], auth=cfg["backend_token"])


server = FastMCPProxy(name="Unraid MCP", client_factory=client_factory, auth=wait_for_auth())
server.run(
    transport="http",
    host=cfg["listen_host"],
    port=int(cfg["listen_port"]),
)
