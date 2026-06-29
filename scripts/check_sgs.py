import json, subprocess, sys
result = subprocess.run(
    ["aws", "ec2", "describe-security-groups", "--region", "us-east-1",
     "--filters", "Name=vpc-id,Values=vpc-0d9b7da4bebc68c2d"],
    capture_output=True, text=True,
)
if result.returncode != 0:
    print("ERROR:", result.stderr)
    sys.exit(1)
data = json.loads(result.stdout)
for sg in data["SecurityGroups"]:
    name = sg.get("GroupName", "")
    desc = sg.get("Description", "")
    if "default" in name.lower() and "VPC" in desc:
        continue
    print(f"--- {sg['GroupId']} ({name}) ---")
    print(f"  Description: {desc}")
    print("  Ingress:")
    for r in sg.get("IpPermissions", []):
        proto = r.get("IpProtocol")
        fp = r.get("FromPort")
        tp = r.get("ToPort")
        groups = [g.get("GroupId") for g in r.get("UserIdGroupPairs", [])]
        cidrs = [c.get("CidrIp") for c in r.get("IpRanges", [])]
        pls = [p.get("PrefixListId") for p in r.get("PrefixListIds", [])]
        print(f"    {proto} {fp}-{tp}: groups={groups} cidrs={cidrs} prefixlists={pls}")
    print("  Egress:")
    for r in sg.get("IpPermissionsEgress", []):
        proto = r.get("IpProtocol")
        fp = r.get("FromPort")
        tp = r.get("ToPort")
        groups = [g.get("GroupId") for g in r.get("UserIdGroupPairs", [])]
        cidrs = [c.get("CidrIp") for c in r.get("IpRanges", [])]
        pls = [p.get("PrefixListId") for p in r.get("PrefixListIds", [])]
        print(f"    {proto} {fp}-{tp}: groups={groups} cidrs={cidrs} prefixlists={pls}")
    print()
