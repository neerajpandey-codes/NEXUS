"""AI chat route; secrets and provider calls stay on the backend."""

from fastapi import APIRouter, Depends, HTTPException, status

from app.core.config import settings
from app.core.dependencies import get_current_user
from app.core.rate_limiting import enforce_user_rate_limit
from app.schemas.chat import ChatRequest, ChatResponse, ConfiguredChatModelResponse
from app.core.supabase_auth import VerifiedUser
from app.services.gemini_chat import GeminiProviderError, GeminiTimeoutError, generate_gemini_reply
from app.services.tavily_search import (
    TavilyNoResultsError,
    TavilySearchError,
    TavilySearchTimeoutError,
    search_tavily,
)

router = APIRouter()


@router.get("/models/current", response_model=ConfiguredChatModelResponse, tags=["models"])
def get_configured_chat_model(
    _current_user: VerifiedUser = Depends(get_current_user),
) -> ConfiguredChatModelResponse:
    """Return the server-selected chat model without exposing provider secrets."""
    return ConfiguredChatModelResponse(
        provider="Google Gemini",
        model_id=settings.gemini_model,
    )


@router.post("/chat", response_model=ChatResponse, tags=["chat"])
def post_chat(
    request: ChatRequest,
    current_user: VerifiedUser = Depends(get_current_user),
) -> ChatResponse:
    """Return one Gemini response for a validated user message."""
    enforce_user_rate_limit(
        endpoint="chat",
        user_id=current_user.user_id,
        limit=settings.chat_rate_limit_requests,
        window_seconds=settings.chat_rate_limit_window_seconds,
    )
    api_key = (settings.gemini_api_key or "").strip()
    if not api_key:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="AI chat is not configured on the server.",
        )

    web_context = None
    search_timeout_seconds = min(
        settings.tavily_timeout_seconds,
        max(1, settings.gemini_timeout_seconds // 4),
    )
    if request.web_search:
        tavily_api_key = (settings.tavily_api_key or "").strip()
        if not tavily_api_key:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail={
                    "code": "web_search_not_configured",
                    "message": "Web Search is not configured on the server.",
                },
            )
        try:
            web_context = search_tavily(
                request.message,
                api_key=tavily_api_key,
                timeout_seconds=search_timeout_seconds,
                max_results=settings.tavily_max_results,
                max_context_characters=settings.gemini_max_web_context_characters,
            )
        except TavilySearchTimeoutError:
            raise HTTPException(
                status_code=status.HTTP_504_GATEWAY_TIMEOUT,
                detail={
                    "code": "web_search_timeout",
                    "message": "Web Search took too long to respond. Please try again.",
                },
            ) from None
        except TavilyNoResultsError:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail={
                    "code": "web_search_no_results",
                    "message": "Web Search found no usable results. Try a different query.",
                },
            ) from None
        except TavilySearchError as error:
            if error.provider_status == 429:
                response_status = status.HTTP_503_SERVICE_UNAVAILABLE
                message = "Web Search is temporarily rate-limited. Please try again shortly."
            elif error.provider_status in (401, 403):
                response_status = status.HTTP_503_SERVICE_UNAVAILABLE
                message = "Web Search is not configured correctly on the server."
            else:
                response_status = status.HTTP_502_BAD_GATEWAY
                message = "Web Search is temporarily unavailable. Please try again."
            raise HTTPException(
                status_code=response_status,
                detail={"code": "web_search_failed", "category": error.category, "message": message},
            ) from None

    try:
        response_text = generate_gemini_reply(
            request.message,
            history=request.history,
            document_context=request.document_context,
            **({"web_context": web_context} if web_context is not None else {}),
            api_key=api_key,
            model=settings.gemini_model,
            timeout_seconds=max(
                1,
                settings.gemini_timeout_seconds
                - (search_timeout_seconds if request.web_search else 0),
            ),
            retry_attempts=settings.gemini_retry_attempts,
            retry_base_delay_seconds=settings.gemini_retry_base_delay_seconds,
        )
    except GeminiTimeoutError:
        raise HTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail="The AI service took too long to respond. Please try again.",
        ) from None
    except GeminiProviderError as error:
        if error.provider_status == 503:
            response_status = status.HTTP_503_SERVICE_UNAVAILABLE
            user_message = "Gemini is temporarily busy. Please try again shortly."
        elif error.provider_status == 504:
            response_status = status.HTTP_504_GATEWAY_TIMEOUT
            user_message = "Gemini is taking too long to respond. Please try again shortly."
        else:
            response_status = status.HTTP_502_BAD_GATEWAY
            user_message = error.diagnostic_message
        raise HTTPException(
            status_code=response_status,
            detail={
                "code": "gemini_provider_error",
                "category": error.category,
                "provider_status": error.provider_status,
                "message": user_message,
            },
        ) from None

    sources = [result.source for result in web_context] if web_context else []
    return ChatResponse(response=response_text, sources=sources)
