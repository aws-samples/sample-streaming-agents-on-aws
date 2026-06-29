"""Data retrieval sub-agent — modeled after ENTenna's sql_agent pattern.

This sub-agent handles all DynamoDB data retrieval and analysis
synchronously. The main streaming agent calls it via wrapper tools,
waits for the complete result, and then constructs a well-formatted
streaming response for the user.

Architecture:
  Main Agent (streaming) → calls tool `query_patient_data`
    → Data Sub-Agent (sync, non-streaming) → queries DynamoDB + analyzes
    → returns structured summary
  Main Agent → streams the formatted answer to the user

This ensures the main agent has all the data it needs before it starts
streaming its response, eliminating the "half-baked response" problem.
"""

from __future__ import annotations

import json
import logging
import os
from typing import Any

from botocore.config import Config as BotoConfig
from strands import Agent
from strands.models import BedrockModel

logger = logging.getLogger(__name__)

_DATA_AGENT_PROMPT = """You are a data retrieval and analysis assistant for pediatric asthma clinical data.

Your role is to:
1. Execute the requested data retrieval from DynamoDB tools
2. Analyze the returned data
3. Return a clear, structured summary of findings

You have access to these tools:
- get_patient(patient_id) — single patient demographics
- list_patients(filters) — cohort listing
- get_symptom_entries(patient_id, from_date, to_date) — symptom diary
- get_act_scores(patient_id, from_date, to_date) — ACT/cACT scores
- get_environmental(region_id, from_date, to_date) — environmental readings
- get_cohort(age_range, instrument) — cohort by criteria
- compute_trend(series, method) — trend analysis
- compute_summary_stats(series) — summary statistics
- compare_windows(a, b, test) — statistical comparison
- correlate(a, b, method) — correlation
- detect_outliers(series, method) — outlier detection
- cohort_percentiles(series, percentiles) — percentile analysis

When answering:
- Execute all necessary tool calls to gather the data
- Perform any requested analytics
- Return a structured summary with key findings
- Include exact numbers from tool outputs (never compute yourself)
- Format dates and IDs clearly
- Keep the response factual and concise — the main agent will format it for the user
"""

# Module-level singleton — created once at startup, reused across requests.
_data_agent: Agent | None = None


def _get_tools() -> list:
    """Import the tools from config.tools at call time to avoid circular imports."""
    from config.tools import (
        cohort_percentiles,
        compare_windows,
        compute_summary_stats,
        compute_trend,
        correlate,
        detect_outliers,
        get_act_scores,
        get_cohort,
        get_environmental,
        get_patient,
        get_symptom_entries,
        list_patients,
    )

    return [
        get_patient,
        list_patients,
        get_symptom_entries,
        get_act_scores,
        get_environmental,
        get_cohort,
        compute_trend,
        compute_summary_stats,
        compare_windows,
        correlate,
        detect_outliers,
        cohort_percentiles,
    ]


def create_data_agent() -> Agent:
    """Create the data retrieval sub-agent with Bedrock model."""
    model_arn = os.getenv("BEDROCK_MODEL_ARN", "")
    if not model_arn:
        raise RuntimeError("BEDROCK_MODEL_ARN not set")

    model = BedrockModel(
        model_id=model_arn,
        boto_client_config=BotoConfig(
            read_timeout=300,
            connect_timeout=180,
            retries={"max_attempts": 3, "mode": "adaptive"},
        ),
    )

    agent = Agent(
        model=model,
        system_prompt=_DATA_AGENT_PROMPT,
        tools=_get_tools(),
    )

    logger.info("data_agent_created", extra={"model_id": model_arn})
    return agent


def get_data_agent() -> Agent:
    """Get or create the singleton data sub-agent."""
    global _data_agent  # noqa: PLW0603
    if _data_agent is None:
        _data_agent = create_data_agent()
    return _data_agent


def query_data(prompt: str) -> str:
    """Execute a data query via the sub-agent synchronously.

    The main streaming agent calls this through a tool wrapper. The sub-agent
    calls DynamoDB tools, analyzes the data, and returns a complete summary.

    Args:
        prompt: Natural language data request (e.g., "Get patient P-0001's
                ACT scores from the last 90 days and compute the trend")

    Returns:
        Structured text summary of the findings.
    """
    agent = get_data_agent()
    try:
        result = agent(prompt)
        return str(result)
    except Exception as e:
        logger.exception("data_agent_query_failed", extra={"prompt_len": len(prompt)})
        return f"Data retrieval failed: {type(e).__name__}: {e}"


def reset_for_tests() -> None:
    """Clear the cached agent — test-only."""
    global _data_agent  # noqa: PLW0603
    _data_agent = None
