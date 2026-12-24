import { messages } from './messages.js';

const storageKey = 'chaino.web.locale';
export let language = 'en';
try {
  if (globalThis.window?.localStorage?.getItem(storageKey) === 'ko') language = 'ko';
} catch { /* Private browsing may disable storage. */ }

export function selectLanguage(next) {
  if (next !== 'en' && next !== 'ko') return;
  language = next;
  try { globalThis.window?.localStorage?.setItem(storageKey, next); } catch { /* Use this tab only. */ }
}

export function t(key, ...args) {
  if (!Object.hasOwn(messages, key)) return '';
  const template = messages[key][language === 'ko' ? 1 : 0];
  return template.replace(/\{(\d+)\}/g, (_, index) => String(args[index]));
}

// Defer formatting for status and console messages that survive a locale change.
export function message(key, ...args) {
  return { toString: () => t(key, ...args) };
}

// Retain the original arguments so existing errors can be displayed in either language.
export function localizedError(key, ...args) {
  const detail = message(key, ...args);
  return Object.assign(new Error(String(detail)), { detail });
}

export function errorDetail(error) {
  return error?.detail ?? diagnostic(error?.message ?? error);
}

// Only process compiler/host diagnostics. Editor contents and program stdout are opaque.
const diagnostics = [
  ['[sim] Program stopped by the user.', '[sim] 프로그램이 사용자에 의해 중단되었습니다.'],
  ['[sim] failed to allocate VM state', '[sim] VM 상태를 할당할 수 없습니다'],
  ['[sim RUNTIME_ERROR]', '[sim 실행 오류]'],
  ['Chaino hostlist is missing.', 'Chaino hostlist가 없습니다.'],
  ['The compiler did not return valid SofiaScript .sfc bytecode.', '컴파일 결과가 올바른 SofiaScript .sfc 바이트코드가 아닙니다.'],
  ['Define MODULE, BOARD and EXPORTS in config.sfon.', 'config.sfon에 MODULE, BOARD, EXPORTS가 선언되어 있어야 합니다.'],
  ['Custom firmware ready', 'Custom Firmware 빌드 완료'],
  ['Invalid request', '요청 파싱 실패'],
  ['Compilation failed', '컴파일 실패'],
  ['Compilation successful', '컴파일 성공'],
  ['Simulator initialization failed', '시뮬레이터 초기화 실패'],
  ["BOARD must be 'pico' or 'oled'", "BOARD 값은 'pico' 또는 'oled'여야 합니다"],
  ["MCU must be 'rp2040'", "MCU 값은 'rp2040'이어야 합니다"],
  ["HOST must be 'chaino'", "HOST 값은 'chaino'여야 합니다"],
  ['unknown config.sfon key', '알 수 없는 config.sfon 키'],
  ['custom firmware requires BOARD', '커스텀 펌웨어에 필요한 설정은 BOARD'],
  ['custom firmware requires EXPORTS', '커스텀 펌웨어에 필요한 설정은 EXPORTS'],
  ['MODULE requires init.sf with a public implementation class', 'MODULE을 사용하려면 init.sf에 공개 구현 클래스가 필요합니다'],
  ['missing public implementation class', '공개 구현 클래스를 찾을 수 없습니다'],
  ['project API differs from imported module', '프로젝트 API가 가져온 모듈과 다릅니다'],
  ['module API unavailable', '모듈 API를 사용할 수 없습니다'],
  ['undeclared variable', '선언되지 않은 변수'],
  ['undefined variable', '정의되지 않은 변수'],
  ['undefined name', '정의되지 않은 이름'],
  ['unexpected token', '예상하지 못한 토큰'],
  ['unexpected end of input', '입력이 예기치 않게 끝났습니다'],
  ['division by zero', '0으로 나눌 수 없습니다'],
  ['out of memory', '메모리 부족'],
  ['session expired; reopen the board and its devices', '세션이 만료되었습니다. 보드와 장치를 다시 여세요'],
];

export function localizeDiagnostic(text) {
  return String(text ?? '').split('\n').map(line => {
    // A project path may contain words that also occur in diagnostics.
    const location = line.match(/^.*?\.(?:sf|sfon|api):\d+(?::\d+)?:\s*/i)?.[0] || '';
    return location + translateLine(line.slice(location.length));
  }).join('\n');
}

function translateLine(line) {
  let result = line;
  for (const [en, ko] of diagnostics) {
    result = language === 'ko' ? result.replaceAll(en, ko) : result.replaceAll(ko, en);
  }
  if (language === 'ko') {
    result = result
      .replace(/unfinished string; close it on the same line, or use \[\[ \]\] for multiple lines/g,
        '문자열이 끝나지 않았습니다. 같은 줄에서 닫거나 여러 줄에는 [[ ]]를 사용하세요')
      .replace(/library '([^']+)' not found/g, "라이브러리 '$1'을 찾을 수 없습니다")
      .replace(/'([^']+)' is already declared/g, "'$1'은 이미 선언되었습니다")
      .replace(/(an expression|a name|'[^']+') expected near (end of file|.+)/g, (_, token, where) => {
        const expected = token === 'an expression' ? '표현식' : token === 'a name' ? '이름' : token;
        return (where === 'end of file' ? '파일 끝' : where + ' 근처') + '에 ' + expected + (token.startsWith("'") ? ' 기호' : '') + ' 필요';
      });
  }
  return result;
}

export function diagnostic(text) {
  return { toString: () => localizeDiagnostic(text) };
}
