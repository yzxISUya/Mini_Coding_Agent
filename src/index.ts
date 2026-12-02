import * as readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { createLLMProvider, type ChatMessage } from './llm.ts';
import { loadConfig} from './config.ts';
import { runAgentTurn } from './agent.ts';
import { createTerminalApprover } from './approval.ts';
import { buildSystemPrompt } from './context.ts';
import { isAbortError } from './retry.ts';
import { ui } from './ui.ts';

const config = loadConfig();
const provider = createLLMProvider(config);
const { prompt: systemPrompt, loadedRuleFile } = await buildSystemPrompt();

const history: ChatMessage[] = [];
const rl = readline.createInterface({ input: stdin, output: stdout });
const confirm = createTerminalApprover(rl);

const ruleInfo = loadedRuleFile ? `, rules=${loadedRuleFile}` : '';
console.log(`对话已开始 [${provider.name}${ruleInfo}]，输入 /exit 退出。`);

let activeTurnController: AbortController | null = null;
let lastSigintAt = 0;
let isExiting = false;

function exitGracefully(): void {
  if (isExiting) return;
  isExiting = true;
  console.log('\n再见！');
  rl.close();
  process.exit(0);
}

function handleSigint(): void {
  const now = Date.now();
  if (now - lastSigintAt < 150) {
    return;
  }
  lastSigintAt = now;

  if (activeTurnController) {
    if (!activeTurnController.signal.aborted) {
      console.log(ui.yellow('\n[正在中断当前任务...（再按一次 Ctrl+C 强制退出）]'));
      activeTurnController.abort();
      return;
    }
    exitGracefully();
    return;
  }

  exitGracefully();
}

// 1. 打字时（rl 接管终端），由 rl 接住 Ctrl+C
rl.on('SIGINT', handleSigint);
// 2. AI 正在回复时，由 process 兜底接住 Ctrl+C
process.on('SIGINT', handleSigint);

try {
  while (true) {
    const rawInput = await rl.question('\n你> ');
    const userInput = rawInput.trim();
    if (!userInput) {
      continue; // 直接按回车就跳过，不发空请求
    }
    if (userInput === '/exit' || userInput === 'exit') {
      break;
    }
    const savedHistoryLength = history.length;
    history.push({ role: 'user', content: userInput });

    const controller = new AbortController();
    activeTurnController = controller;
    try {
      await runAgentTurn({
        provider,
        instructions: systemPrompt,
        history,
        confirm,
        signal: controller.signal,
      });
    } catch (error: unknown) {
      // 整轮原子回滚，防止半截 assistant/tool 污染上下文
      history.length = savedHistoryLength;
      if (isAbortError(error) || controller.signal.aborted) {
        console.log(ui.yellow('\n[已中断当前回复，可继续输入]'));
      } else {
        const message = error instanceof Error ? error.message : String(error);
        console.error(ui.red(`\n[请求失败] ${message}`));
      }
    } finally {
      activeTurnController = null;
    }
  }
} finally {
  rl.close();
}

/*
补充：
现代 JavaScript 的 ES Modules 支持 Top-level await（顶层 await）
也就是说，在 ES Module 的顶层作用域中，可以直接使用 await，不需要额外包裹 async function
*/