"""python -m helpdesk  — reads HELPDESK_BIND, HELPDESK_PORT, HELPDESK_CERT, HELPDESK_KEY, HELPDESK_LOCAL_PORT.

HELPDESK_LOCAL_PORT (optional) adds a plain-HTTP listener on 127.0.0.1 that serves only /api/webhooks/,
so monitoring running on this same server can post alerts without trusting the self-signed certificate.
"""
import asyncio
import os

import uvicorn


async def main():
    cert, key = os.environ.get("HELPDESK_CERT"), os.environ.get("HELPDESK_KEY")
    servers = [uvicorn.Server(uvicorn.Config(
        "helpdesk.main:app", host=os.environ.get("HELPDESK_BIND", "127.0.0.1"),
        port=int(os.environ.get("HELPDESK_PORT", "8443" if cert else "8080")),
        ssl_certfile=cert or None, ssl_keyfile=key or None, proxy_headers=True, log_level="info"))]
    local = int(os.environ.get("HELPDESK_LOCAL_PORT", "0") or 0)
    if local:
        servers.append(uvicorn.Server(uvicorn.Config("helpdesk.main:app", host="127.0.0.1", port=local, log_level="warning")))
    await asyncio.gather(*(s.serve() for s in servers))


if __name__ == "__main__":
    asyncio.run(main())
