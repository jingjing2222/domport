"""Remove environment and stack trace data from Gradle's JUnit reports."""
import json
import pathlib
import sys
import xml.etree.ElementTree as ET


def read_suite(path):
    root = ET.parse(path).getroot()
    if root.tag != "testsuite":
        raise ValueError("Expected a single Gradle testsuite")
    data = {k: root.attrib[k] for k in ("name", "tests", "errors", "failures", "skipped")}
    cases = []
    for case in root.findall("testcase"):
        failures = case.findall("failure")
        cases.append({
            "name": case.attrib["name"],
            "classname": case.attrib["classname"],
            "invalid": len(failures) > 1 or any(c.tag != "failure" for c in case),
            "failure": failures[0].attrib["type"] if failures else None,
        })
    data["cases"] = cases
    return data


if __name__ == "__main__":
    directory = pathlib.Path(sys.argv[1])
    print(json.dumps([read_suite(file) for file in sorted(directory.glob("TEST-*.xml"))]))
