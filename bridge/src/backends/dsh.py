"""One isolated SDK invocation. No incoming text goes into CLI options or patch files."""
from importlib.metadata import version
import json
from pathlib import Path
import sys


def chat(request, harness):
    work = Path.cwd()
    system, *dialogue = request["messages"]
    with harness(
        profile="sdk-minimal",
        patches=(str(Path(__file__).with_suffix(".patch.yml").resolve()),),
        dsh_home=str(work / "home"),
        cwd=str(work),
        runtime_cwd=str(work),
        provider="deepseek-official",
        model=request["model"],
        api_key=request["apiKey"],
        base_url=request.get("baseUrl"),
        env={"DSH_SYSTEM_PROMPT": system["content"]},
    ) as client:
        result = client.run(json.dumps(dialogue, ensure_ascii=False))
    if result.finish_reason != "completed" or not result.final_response:
        raise ValueError("No completed response")
    return {"text": result.final_response}


if __name__ == "__main__":
    for package in ("deepseek-harness-sdk", "deepseek-harness-runtime-bin"):
        if version(package) != "0.3.0rc2":
            raise RuntimeError("Unsupported Harness SDK/runtime")
    from deepseek_harness import DeepSeekHarness
    json.dump(chat(json.load(sys.stdin), DeepSeekHarness), sys.stdout, ensure_ascii=False)
