"""Lambda handler for the DataStack seeder custom resource.

CloudFormation invokes this handler with a custom-resource event. The
handler translates the event into a call to `seed_ddb.seed_demo_data` and
wraps the result in the response shape CFN expects.

* Create / Update events  -> run the seeder, return the row counts as Data.
* Delete events           -> no-op. The seeded rows are just data; the
                              tables themselves are owned by the stack.

Errors inside `seed_demo_data` (missing env var, moto-only botocore shim)
propagate as an exception — the CDK `Provider` framework converts that
into a FAILED CloudFormation event so operators see the failure in the
stack console.
"""

from __future__ import annotations

from typing import Any

import seed_ddb

PHYSICAL_RESOURCE_ID = "asp-seeder-v1"


def handler(event: dict[str, Any], _context: Any) -> dict[str, Any]:
    request_type = event.get("RequestType", "")
    if request_type == "Delete":
        return {
            "PhysicalResourceId": event.get("PhysicalResourceId", PHYSICAL_RESOURCE_ID),
            "Data": {"status": "deleted"},
        }

    # ResourceProperties arrive as strings; the seed value is optional.
    props = event.get("ResourceProperties", {}) or {}
    seed_raw = props.get("Seed", "42")
    try:
        seed = int(seed_raw)
    except (TypeError, ValueError) as exc:
        raise ValueError(
            f"Seed {seed_raw!r} must be an integer (passed via CFN ResourceProperties)",
        ) from exc

    summary = seed_ddb.seed_demo_data(seed=seed)
    return {
        "PhysicalResourceId": PHYSICAL_RESOURCE_ID,
        "Data": {"status": "seeded", **summary},
    }
