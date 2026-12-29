// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Installation owns a Linux process group so cancellation also stops nested downloads.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

// Keep the installer in the server bundle so desktop builds need no checkout.
const install = `
set -euo pipefail
fetch() {
  curl -fsSL --retry 3 --max-time 600 "$1" -o archive.tar.gz
  echo "$2  archive.tar.gz" | sha256sum -c -
  mkdir -p "$3"
  tar xzf archive.tar.gz --strip-components=1 -C "$3"
  rm archive.tar.gz
}
fetch https://codeload.github.com/milind-soni/mana-voice/tar.gz/a297ac7e411a91c9975f62b46d14feee8d6b0715 00d70c4500d3380115d50a90857b9a5b41e6234c8db3dba46e98d965c2f011a4 .
fetch https://github.com/ggml-org/llama.cpp/releases/download/b13489/llama-b13489-bin-ubuntu-x64.tar.gz 80644bc12ebec962006cc863ffa85656ea457238023c82dc5a9a810970e72584 llama
./llama/llama-server --version
sed -i 's|"/opt/homebrew/bin/llama-server"|"./llama/llama-server"|' contextual.py
if ! command -v uv >/dev/null; then
  fetch https://github.com/astral-sh/uv/releases/download/0.9.18/uv-x86_64-unknown-linux-gnu.tar.gz c2def3db178ade63933fa15ffc96e882c196ce53e06173dcee05b36c5f6f68f5 tools
  export PATH="$PWD/tools:$PATH"
fi
uv venv --relocatable --python 3.12
uv pip install --python .venv/bin/python --index https://download.pytorch.org/whl/cpu 'torch==2.6.0+cpu'
uv pip install --python .venv/bin/python -r requirements.txt
.venv/bin/python fetch.py
`;

export async function installMana(
  directory: string,
  signal: AbortSignal,
  progress: (bytes: number) => void,
) {
  await NodeFSP.mkdir(NodePath.dirname(directory), { recursive: true });
  const staging = await NodeFSP.mkdtemp(directory + ".part-");
  try {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const child = NodeChildProcess.spawn("bash", ["-c", install], {
        cwd: staging,
        detached: true,
        stdio: ["ignore", "ignore", "pipe"],
      });
      let detail = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        detail = (detail + chunk).slice(-1024);
      });
      const abort = () => {
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        }
      };
      signal.addEventListener("abort", abort, { once: true });
      const timer = setInterval(() => {
        void NodeFSP.readdir(staging + "/models", { recursive: true })
          .then(async (files) => {
            const sizes = await Promise.all(
              files.map(
                async (file) => (await NodeFSP.stat(NodePath.join(staging, "models", file))).size,
              ),
            );
            progress(sizes.reduce((sum, size) => sum + size, 0));
          })
          .catch(() => undefined);
      }, 1000);
      child.once("error", reject);
      child.once("close", (code) => {
        clearInterval(timer);
        signal.removeEventListener("abort", abort);
        if (code === 0) resolve();
        else reject(new Error("Mana installation failed. " + detail.trim()));
      });
    });
    signal.throwIfAborted();
    await NodeFSP.rename(staging, directory);
    return directory;
  } finally {
    await NodeFSP.rm(staging, { recursive: true, force: true });
  }
}
