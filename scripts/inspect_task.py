import json, sys
path = sys.argv[1] if len(sys.argv) > 1 else "/tmp/asp-task.json"
with open(path) as f:
    t = json.load(f)["tasks"][0]
print("platformVersion:", t.get("platformVersion"))
print("launchType:", t.get("launchType"))
print("stopCode:", t.get("stopCode"))
print("stoppedReason:", t.get("stoppedReason"))
print("connectivity:", t.get("connectivity"))
print()
for a in t.get("attachments", []):
    print("attachment type:", a.get("type"))
    for d in a.get("details", []):
        print(" ", d.get("name"), "=", d.get("value"))
print()
for c in t.get("containers", []):
    name = c.get("name")
    exitc = c.get("exitCode")
    ls = c.get("lastStatus")
    reason = c.get("reason")
    print(f"container {name}: exit={exitc} lastStatus={ls} reason={reason}")
