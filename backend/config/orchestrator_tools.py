"""Orchestrator tools for the main streaming agent.

These tools act as the interface between the main (streaming) agent and the
data sub-agent. When the main agent needs data, it calls one of these tools
which internally invoke the data sub-agent synchronously. The sub-agent
handles all the DynamoDB queries and analysis, returning a complete summary
that the main agent can then stream to the user.

This is the same pattern ENTenna uses with its sql_agent — the main agent
waits for the sub-agent to finish all data work before formulating its
response.
"""

from __future__ import annotations

try:
    from strands import tool
except ImportError:

    def tool(fn):  # type: ignore[misc]
        fn._is_tool = True
        return fn


from config.data_agent import query_data


@tool
def retrieve_patient_data(request: str) -> str:
    """Retrieve and analyze patient data from the clinical database.

    Use this tool when you need to look up patient information, symptom
    entries, ACT/cACT scores, environmental data, or perform analytics
    on patient data.

    The request should be a clear description of what data you need, e.g.:
    - "Get patient P-0001's demographics and their ACT scores from 2024-06-01 to 2024-12-31"
    - "List all patients in region R2 with age between 5 and 10"
    - "Get symptom entries for P-0042 from 2024-09-01 to 2024-12-01 and compute trend"
    - "Compare ACT scores between two 30-day windows for patient P-0015"

    Args:
        request: Natural language description of the data you need.

    Returns:
        A structured summary of the retrieved data and any analysis results.
    """
    return query_data(request)


@tool
def analyze_cohort(request: str) -> str:
    """Analyze a cohort of patients from the clinical database.

    Use this tool for questions that involve multiple patients, cohort
    comparisons, or population-level analytics.

    Examples:
    - "Find all patients with declining ACT trends in the last 90 days"
    - "Compare environmental factors between region R1 and R3"
    - "Get percentile distribution of ACT scores for cACT patients aged 4-11"
    - "Which patients had the most nighttime wakings in the last 30 days?"

    Args:
        request: Natural language description of the cohort analysis needed.

    Returns:
        A structured summary of the cohort analysis results.
    """
    return query_data(request)
