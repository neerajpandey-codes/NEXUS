"""Bound request bodies for selected upload endpoints before form parsing."""

from starlette.responses import JSONResponse


class PdfRequestBodyLimitMiddleware:
    """Buffer only bounded PDF extraction bodies, then replay them to FastAPI.

    The cap is applied to the complete multipart request, including its
    boundaries and headers. Content-Length is an early-rejection hint only;
    requests without a valid length are enforced while receiving body chunks.
    """

    def __init__(self, app, *, path: str, max_body_bytes: int, error_message: str = "PDF upload request body is too large.") -> None:
        self.app = app
        self.path = path
        self.max_body_bytes = max_body_bytes
        self.error_message = error_message

    async def __call__(self, scope, receive, send) -> None:
        if (
            scope.get("type") != "http"
            or scope.get("method") != "POST"
            or scope.get("path") != self.path
        ):
            await self.app(scope, receive, send)
            return

        declared_length = self._content_length(scope)
        if declared_length is not None and declared_length > self.max_body_bytes:
            await self._reject(scope, receive, send, self.error_message)
            return

        body = bytearray()
        while True:
            message = await receive()
            if message.get("type") == "http.disconnect":
                return
            if message.get("type") != "http.request":
                continue

            chunk = message.get("body", b"")
            if len(body) + len(chunk) > self.max_body_bytes:
                await self._reject(scope, receive, send, self.error_message)
                return
            body.extend(chunk)
            if not message.get("more_body", False):
                break

        request_body = bytes(body)
        del body
        replayed = False

        async def replay_receive():
            nonlocal replayed
            if not replayed:
                replayed = True
                return {"type": "http.request", "body": request_body, "more_body": False}
            return await receive()

        await self.app(scope, replay_receive, send)

    @staticmethod
    def _content_length(scope) -> int | None:
        values = [
            value
            for name, value in scope.get("headers", [])
            if name.lower() == b"content-length"
        ]
        if len(values) != 1:
            return None
        try:
            raw_value = values[0].strip()
            if not raw_value or not raw_value.isdigit():
                return None
            return int(raw_value)
        except (ValueError, OverflowError):
            return None

    @staticmethod
    async def _reject(scope, receive, send, error_message: str) -> None:
        response = JSONResponse(
            status_code=413,
            content={"detail": error_message},
        )
        await response(scope, receive, send)
