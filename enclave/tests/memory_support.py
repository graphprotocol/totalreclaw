"""A chat app for the tests of the memory tools."""

from __future__ import annotations

import json
from typing import Any

from starlette.testclient import TestClient

from tests.mcp_support import legacy_body, legacy_headers
from tests.test_connect import connect


class Host:
    """A chat app that is connected to one vault."""

    def __init__(self, client: TestClient, phrase: str, **request: str) -> None:
        self.http = client
        tokens = connect(client, phrase, **request)
        self.token, self.refresh_token = tokens["access_token"], tokens["refresh_token"]

    def raw(self, tool: str, **arguments: Any) -> dict[str, Any]:
        body = legacy_body("tools/call", {"name": f"totalreclaw_{tool}", "arguments": arguments})
        response = self.http.post("/mcp", json=body, headers=legacy_headers(self.token))
        assert response.status_code == 200, response.text
        result: dict[str, Any] = response.json()["result"]
        return result

    def call(self, tool: str, **arguments: Any) -> dict[str, Any]:
        result = self.raw(tool, **arguments)
        answer = result.get("structuredContent")
        if answer is None:
            return {"error": result["content"][0]["text"]}
        assert json.loads(result["content"][0]["text"]) == answer
        assert result.get("isError", False) is ("error" in answer)
        return dict(answer)

    def save(self, text: str, **more: Any) -> dict[str, Any]:
        [answer] = self.call("remember", facts=[{"text": text, **more}])["results"]
        return dict(answer)

    def texts(self, query: str, **more: Any) -> list[str]:
        return [memory["text"] for memory in self.call("recall", query=query, **more)["memories"]]
