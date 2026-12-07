import { executeRunnerRequest } from './executor.mjs';
import { runnerRequestLimit } from './command-policy.mjs';

async function readStdin(maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > maxBytes) {
      throw Object.assign(new Error('runner_request_too_large'), {
        code: 'runner_request_too_large',
        limit: maxBytes,
        length: total,
      });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function tooLargeResponse(length) {
  return {
    ok: false,
    error: 'runner_request_too_large',
    limit: runnerRequestLimit,
    length,
    detail: `The runner request is ${length} bytes once JSON-encoded; the transport limit is ${runnerRequestLimit} bytes. Write the command to a script file and run the file, or split the work into smaller requests.`,
  };
}

function sanitizeRequest(request) {
  // SSH (#1379) and secret (#1464) grants are served only by the resident daemon's broker sockets; a local/one-shot runner drops them.
  if (request && typeof request === 'object') {
    delete request.ssh;
    delete request.secrets;
  }
  return request;
}

// Resident NDJSON worker mode (`runner.mjs --loop`): amortizes Node/ESM startup across repeated LocalManager and
// direct local harness operations while preserving the exact stripped environment and executeRunnerRequest contract.
async function runLoop() {
  const maxFrameBytes = runnerRequestLimit + 4096;
  let buffer = Buffer.alloc(0);
  let discarding = false;
  let discardedBytes = 0;
  let stdinClosed = false;
  let inFlight = 0;

  const maybeExit = () => {
    if (stdinClosed && inFlight === 0) process.exit(0);
  };

  const writeLine = payload => {
    if (!process.stdout.writableEnded && !process.stdout.destroyed) {
      process.stdout.write(JSON.stringify(payload) + '\n');
    }
  };

  const handleFrame = lineBuf => {
    const raw = lineBuf.toString('utf8').trim();
    if (!raw) return;
    let envelope;
    try {
      envelope = JSON.parse(raw);
    } catch {
      writeLine({ id: null, response: { ok: false, error: 'local_runner_invalid_request' } });
      return;
    }
    const id = envelope?.id ?? null;
    const request = envelope?.request;
    const reqBytes = request !== undefined ? Buffer.byteLength(JSON.stringify(request), 'utf8') : 0;
    if (reqBytes > runnerRequestLimit) {
      writeLine({ id, response: tooLargeResponse(reqBytes) });
      return;
    }
    inFlight++;
    void executeRunnerRequest(sanitizeRequest(request), { daemon: false })
      .then(
        response => writeLine({ id, response }),
        error => writeLine({ id, error: String(error?.message || error || 'runner_operation_failed') }),
      )
      .finally(() => {
        inFlight--;
        maybeExit();
      });
  };

  process.stdin.on('data', chunk => {
    let data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    while (data.length > 0) {
      if (discarding) {
        const nl = data.indexOf(0x0a);
        if (nl < 0) {
          discardedBytes += data.length;
          return;
        }
        discardedBytes += nl;
        discarding = false;
        const total = discardedBytes;
        discardedBytes = 0;
        writeLine({ id: null, response: tooLargeResponse(total) });
        data = data.subarray(nl + 1);
        continue;
      }
      const nl = data.indexOf(0x0a);
      if (nl < 0) {
        if (buffer.length + data.length > maxFrameBytes) {
          discarding = true;
          discardedBytes = buffer.length + data.length;
          buffer = Buffer.alloc(0);
          return;
        }
        buffer = buffer.length === 0 ? data : Buffer.concat([buffer, data]);
        return;
      }
      const lineLen = buffer.length + nl;
      if (lineLen > maxFrameBytes) {
        buffer = Buffer.alloc(0);
        writeLine({ id: null, response: tooLargeResponse(lineLen) });
      } else {
        const frame = buffer.length === 0 ? data.subarray(0, nl) : Buffer.concat([buffer, data.subarray(0, nl)]);
        buffer = Buffer.alloc(0);
        handleFrame(frame);
      }
      data = data.subarray(nl + 1);
    }
  });

  const onEnd = () => {
    if (buffer.length > 0 && !discarding) {
      const trailing = buffer;
      buffer = Buffer.alloc(0);
      handleFrame(trailing);
    }
    stdinClosed = true;
    maybeExit();
  };
  process.stdin.once('end', onEnd);
  process.stdin.once('close', onEnd);
  process.stdout.on('error', () => process.exit(0));
}

const arg = process.argv[2] || '';
if (arg === '--loop') {
  await runLoop();
} else {
  let request;
  if (arg === '--stdin') {
    try {
      request = JSON.parse(await readStdin(runnerRequestLimit));
    } catch (error) {
      if (error?.code === 'runner_request_too_large') {
        process.stdout.write(JSON.stringify(tooLargeResponse(error.length)));
        process.exit(0);
      }
      throw error;
    }
  } else {
    request = JSON.parse(Buffer.from(arg, 'base64url').toString());
  }

  const result = await executeRunnerRequest(sanitizeRequest(request), { daemon: false });
  process.stdout.write(JSON.stringify(result));
}
