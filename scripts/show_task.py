import json, sys
d = json.load(sys.stdin)
if not d.get("tasks"):
    print("no tasks")
    sys.exit(0)
t = d["tasks"][0]
print(f"TaskArn: {t.get('taskArn')}")
print(f"lastStatus: {t.get('lastStatus')}  desiredStatus: {t.get('desiredStatus')}")
print(f"stopCode: {t.get('stopCode')}")
print(f"stoppedReason: {t.get('stoppedReason')}")
print(f"healthStatus: {t.get('healthStatus')}")
print(f"connectivity: {t.get('connectivity')}  connectivityAt: {t.get('connectivityAt')}")
print(f"pullStartedAt: {t.get('pullStartedAt')}  pullStoppedAt: {t.get('pullStoppedAt')}")
print(f"startedAt: {t.get('startedAt')}  stoppedAt: {t.get('stoppedAt')}")
for c in t.get("containers", []):
    print(f"--- container: {c.get('name')} ---")
    print(f"  lastStatus: {c.get('lastStatus')}")
    print(f"  exitCode: {c.get('exitCode')}")
    print(f"  reason: {c.get('reason')}")
    print(f"  healthStatus: {c.get('healthStatus')}")
