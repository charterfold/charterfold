import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import type { CommandResult, CommandRunner } from "@charterfold/core";

function bytesFromSize(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*(b|k|kb|m|mb|g|gb)?$/i.exec(value.trim());
  if (match === null) return undefined;
  const amount = Number(match[1]);
  const unit = (match[2] ?? "b").toLowerCase();
  const factor =
    unit === "gb" || unit === "g"
      ? 1024 ** 3
      : unit === "mb" || unit === "m"
        ? 1024 ** 2
        : unit === "kb" || unit === "k"
          ? 1024
          : 1;
  return amount * factor;
}

interface FakeContainer {
  name: string;
  service: Record<string, unknown>;
}

export class FakeOrcaProvisionRunner implements CommandRunner {
  calls: string[][] = [];
  containers: Record<string, FakeContainer> = {};

  private ok(stdout = ""): CommandResult {
    return { exitCode: 0, stdout, stderr: "" };
  }

  private fail(stderr: string): CommandResult {
    return { exitCode: 1, stdout: "", stderr };
  }

  private serviceFor(composeFile: string): Record<string, unknown> {
    const doc = parse(readFileSync(composeFile, "utf8")) as {
      services: Record<string, Record<string, unknown>>;
    };
    return Object.values(doc.services)[0];
  }

  private inspectFor(container: FakeContainer): Record<string, unknown> {
    const service = container.service;
    const name = String(service.container_name);
    const labels = (service.labels ?? {}) as Record<string, string>;
    const mounts = ((service.volumes ?? []) as string[]).map((volume) => {
      const readOnly = volume.endsWith(":ro");
      const body = readOnly ? volume.slice(0, -3) : volume;
      const first = body.indexOf(":");
      const last = body.lastIndexOf(":");
      const source = body.slice(0, first);
      const destination = first === last ? body.slice(first + 1) : body.slice(first + 1, last);
      return { Source: source, Destination: destination, RW: !readOnly };
    });
    const portBindings: Record<string, Array<{ HostIp: string; HostPort: string }>> = {};
    for (const port of (service.ports ?? []) as string[]) {
      const [addressAndTarget, protocolRaw] = port.split("/");
      const protocol = protocolRaw ?? "tcp";
      const parts = addressAndTarget.split(":");
      const target = parts[parts.length - 1];
      const hostPort = parts[parts.length - 2];
      const hostIp = parts.length >= 3 ? parts[0] : "";
      const key = `${target}/${protocol}`;
      portBindings[key] ??= [];
      portBindings[key].push({ HostIp: hostIp, HostPort: hostPort });
    }
    const environment = (service.environment ?? {}) as Record<string, string>;
    return {
      Name: `/${name}`,
      State: { Running: true },
      Config: {
        Image: service.image,
        Hostname: service.hostname,
        User: service.user,
        Labels: labels,
        Env: Object.entries(environment).map(([key, value]) => `${key}=${value}`),
        ...(Array.isArray(service.command) ? { Cmd: service.command } : {}),
      },
      HostConfig: {
        RestartPolicy: { Name: service.restart },
        ShmSize: bytesFromSize(service.shm_size),
        Memory: bytesFromSize(service.mem_limit),
        MemorySwap: bytesFromSize(service.memswap_limit),
        PortBindings: portBindings,
      },
      Mounts: mounts,
    };
  }

  async run(command: string, args: string[]): Promise<CommandResult> {
    assert.equal(command, "docker");
    this.calls.push([...args]);
    if (args[0] === "ps") {
      const lines = Object.values(this.containers).map((container) => {
        const labels = (container.service.labels ?? {}) as Record<string, string>;
        return JSON.stringify({
          Names: container.name,
          Labels: Object.entries(labels)
            .map(([key, value]) => `${key}=${value}`)
            .join(","),
        });
      });
      return this.ok(lines.length > 0 ? `${lines.join("\n")}\n` : "");
    }
    if (args[0] === "build") return this.ok("");
    if (args[0] === "rm") {
      delete this.containers[args[2]];
      return this.ok("");
    }
    if (args[0] === "compose") {
      const composeFile = args[args.indexOf("-f") + 1];
      const service = this.serviceFor(composeFile);
      const name = String(service.container_name);
      if (args.includes("up")) {
        this.containers[name] = { name, service };
        return this.ok("");
      }
      if (args.includes("down")) {
        delete this.containers[name];
        return this.ok("");
      }
      return this.ok("");
    }
    if (args[0] === "inspect") {
      const container = this.containers[args[1]];
      if (container === undefined) return this.fail("No such object");
      return this.ok(JSON.stringify([this.inspectFor(container)]));
    }
    if (args[0] === "exec") {
      let index = 1;
      if (args[index] === "-i") index++;
      if (args[index] === "-u") index += 2;
      const containerName = args[index++];
      if (this.containers[containerName] === undefined) return this.fail("unknown container");
      const tool = args[index++];
      if (tool === "orca-ide" && args[index] === "bot" && args[index + 1] === "list") {
        return this.ok(JSON.stringify({ ok: true, result: { bots: [] } }));
      }
      return this.ok("");
    }
    return this.fail(`unexpected command: ${args.join(" ")}`);
  }
}
