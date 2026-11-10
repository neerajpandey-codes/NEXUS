"""Create text-only alternative prompts for a saved image concept."""

import json
from uuid import uuid4

from pydantic import ValidationError

from app.schemas.images import ImagePromptVariation, ImagePromptVariationsResponse
from app.services.gemini_chat import generate_gemini_reply
from app.services.image_generation import MAX_PROMPT_CHARACTERS

IMAGE_VARIATION_SYSTEM_INSTRUCTION = (
    "You create exactly three alternative text-to-image prompts inspired only by the supplied "
    "original prompt. No source image is provided; do not claim to have seen or analyzed one. "
    "Preserve the original subject and core concept in every option. Give each option a noticeably "
    "different visual direction by changing a useful combination of lighting, environment, atmosphere, "
    "composition, camera framing, or artistic style. Do not introduce unrelated subjects or change "
    "the user's intent. Write detailed English prompts suitable for Stable Diffusion XL and keep each "
    "prompt within 2,000 characters. Return only valid JSON in this exact shape: "
    '{"variations":[{"title":"Short visual direction","prompt":"Detailed image prompt"},'
    '{"title":"Short visual direction","prompt":"Detailed image prompt"},'
    '{"title":"Short visual direction","prompt":"Detailed image prompt"}]}. Do not include IDs, '
    "markdown, or commentary."
)


class ImagePromptVariationsOutputError(Exception):
    """Raised when Gemini returns malformed or unusable variation prompts."""


def generate_image_prompt_variations(
    original_prompt: str,
    *,
    api_key: str,
    model: str,
    timeout_seconds: int,
    retry_attempts: int,
    retry_base_delay_seconds: float,
) -> ImagePromptVariationsResponse:
    clean_prompt = original_prompt.strip()
    if not clean_prompt or len(clean_prompt) > MAX_PROMPT_CHARACTERS:
        raise ValueError("The saved image prompt is invalid.")

    response_text = generate_gemini_reply(
        json.dumps({"original_image_prompt": clean_prompt}, ensure_ascii=False),
        api_key=api_key,
        model=model,
        timeout_seconds=timeout_seconds,
        retry_attempts=retry_attempts,
        retry_base_delay_seconds=retry_base_delay_seconds,
        additional_system_instruction=IMAGE_VARIATION_SYSTEM_INSTRUCTION,
    )
    if len(response_text) > 12_000:
        raise ImagePromptVariationsOutputError
    try:
        parsed = json.loads(response_text)
        candidates = parsed["variations"]
        if not isinstance(candidates, list) or len(candidates) != 3:
            raise ImagePromptVariationsOutputError
        variations = [
            ImagePromptVariation(
                variation_id=uuid4(),
                title=candidate["title"],
                prompt=candidate["prompt"],
            )
            for candidate in candidates
        ]
        normalized_prompts = {item.prompt.casefold() for item in variations}
        if len(normalized_prompts) != 3:
            raise ImagePromptVariationsOutputError
        return ImagePromptVariationsResponse(variations=variations)
    except (KeyError, TypeError, json.JSONDecodeError, ValidationError) as error:
        raise ImagePromptVariationsOutputError from error
