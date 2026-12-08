// The YoWASP version is pinned, so that new releases don't break synthesis
// unnoticed. Test before bumping: in 0.71 (both 0.71.1284 and 0.71.188-dev),
// ABC crashes with an uncaught WebAssembly.Exception.
import { runYosys, Exit as YosysExit } from 'https://cdn.jsdelivr.net/npm/@yowasp/yosys@0.70.1258/gen/bundle.js';
import { loadVerilator, getWASMMemory, getVerilatorFactory, moduleInstFn } from './verilator-loader.js';
import { yosys2digitaljs, io_ui, prepare_yosys_script, prepare_verilator_args } from 'yosys2digitaljs/core';

class StreamCollector {
    constructor() {
        this.chunks = [];
        this.totalLength = 0;
    }

    push(chunk) {
        this.chunks.push(chunk);
        this.totalLength += chunk.length;
    }

    toString() {
        const result = new Uint8Array(this.totalLength);
        let offset = 0;
        for (const chunk of this.chunks) {
            result.set(chunk, offset);
            offset += chunk.length;
        }
        return new TextDecoder().decode(result);
    }
}

function pathBasename(path) {
    const parts = path.split(/[\\/]/);
    return parts[parts.length - 1];
}

function loadYosysRuntime() {
    const opts = {
        fetchProgress: () => {},
        stdout: data => {},
        stderr: data => {},
        synchronously: false
    }

    return runYosys([], {}, opts);
}

function loadVerilatorRuntime() {
    return loadVerilator();
}


const initializationPromise = Promise.all([
    loadYosysRuntime(),
    loadVerilatorRuntime()
]).then(() => {
    console.log('[Worker] Environment ready (Yosys + Verilator)');
}).catch(err => {
    console.error('[Worker] Initialization failed', err);
});

// Last lines of a log, without terminal color codes.
function logTail(log, lines) {
    return log.replace(/\x1b\[[0-9;]*m/g, '').trimEnd().split('\n').slice(-lines).join('\n');
}

// A crash inside WebAssembly code (uncaught C++ exception or a trap).
// WebAssembly.Exception is missing in older browsers.
function isWasmCrash(err) {
    return (typeof WebAssembly.Exception === 'function' && err instanceof WebAssembly.Exception)
        || err instanceof WebAssembly.RuntimeError;
}

// Readable description of a thrown value; not everything thrown is an Error
// (e.g. WebAssembly.Exception has no message).
function describeError(err) {
    if (isWasmCrash(err))
        return 'Internal error (crash in WebAssembly code)';
    if (err instanceof Error)
        return err.message || err.name;
    return String(err);
}

async function runYosysOnFiles(files, options) {
    const YOSYS_OUTPUT = 'output.json';

    const stdoutCollector = new StreamCollector();
    const stderrCollector = new StreamCollector();

    try {
        const filenames = Object.keys(files);
        const yosysArgs = ['-p', prepare_yosys_script(filenames, options), '-o', YOSYS_OUTPUT];

        const result = runYosys(yosysArgs, files, {
            stdout: data => data ? stdoutCollector.push(data) : null,
            stderr: data => data ? stderrCollector.push(data) : null,
            synchronously: true,
        });
        const yosysJson = JSON.parse(result[YOSYS_OUTPUT]);
        return [0, yosysJson, stdoutCollector.toString(), stderrCollector.toString()];
    } catch (e) {
        if (e instanceof YosysExit) {
            return [e.code, {}, stdoutCollector.toString(), stderrCollector.toString()];
        } else if (isWasmCrash(e)) {
            // Yosys crashed, instead of exiting with an error. Report it
            // with the end of the log, which tells where it happened.
            return [null, {}, stdoutCollector.toString(), stderrCollector.toString()];
        } else {
            throw e;
        }
    }
}

async function runVerilatorOnFiles(files) {
    try {
        const stdoutCollector = [];
        const stderrCollector = [];

        const verilatorFactory = getVerilatorFactory();
        const verilator = await verilatorFactory({
            instantiateWasm: moduleInstFn(),
            noInitialRun: true,
            noExitRuntime: true,
            print: (s) => { stdoutCollector.push(s); },
            printErr: (s) => { stderrCollector.push(s); },
            wasmMemory: getWASMMemory(),
        });

        const filenames = Object.keys(files);

        filenames.forEach((filename) => {
            verilator.FS.writeFile(filename, files[filename]);
        });

        const args = prepare_verilator_args(filenames);
        verilator.callMain(args);

        const lintLines = stderrCollector.length > 0 ? stderrCollector.slice(0, -1) : [];
        const verilator_re = /^%(Warning|Error)[^:]*: ([^:]*):([0-9]+):([0-9]+): (.*)$/;

        const lint = lintLines
            .map(line => line.match(verilator_re))
            .filter(result => result != null)
            .map(result => {
                return {
                    type: result[1],
                    file: pathBasename(result[2]),
                    line: Number(result[3]),
                    column: Number(result[4]),
                    message: result[5]
                }
            });

        return lint;
    } catch (e) {
        console.error('[Worker] Verilator linting failed', e);
        return [];
    }
}

self.onmessage = async (e) => {
    const {type, params } = e.data;

    if (type === 'synthesizeAndLint') {
        const { files, options } = params;
        try {
            await initializationPromise;

            const lintPromise = options.lint ? runVerilatorOnFiles(files) : Promise.resolve([]);
            const synthesisPromise = runYosysOnFiles(files, options);

            const [lint, [yosysExit, yosysResult, ystdout, ystderr]] = await Promise.all([lintPromise, synthesisPromise]);

            let circuit = undefined;
            if (yosysExit === 0) {
                circuit = yosys2digitaljs(yosysResult, options);
                io_ui(circuit);
            }

            const synthesisResult = yosysExit === 0
            ? {
                type: 'success',
                result: circuit
            } : yosysExit === null
            ? {
                type: 'failure',
                message: 'Yosys crashed (internal error in the WebAssembly build of Yosys)',
                exitCode: yosysExit,
                stdout: ystdout,
                stderr: logTail(ystdout + ystderr, 30)
            } : {
                type: 'failure',
                message: 'Yosys synthesis failed',
                exitCode: yosysExit,
                stdout: ystdout,
                stderr: ystderr
            }

            self.postMessage({type: 'synthesisFinished', output: synthesisResult, lint: lint});
        } catch (err) {
            self.postMessage({type: 'synthesisFinished', output: {type: 'error', message: describeError(err)} , lint: []});
        }
    } else {
        throw new Error(`[Worker] Unexpected message ${(e.data).type}`);
    }
}

self.onerror = (event) => {
    console.error('[Worker] Failure', event);
};
