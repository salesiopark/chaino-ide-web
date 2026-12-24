// Builds the Sofia + Chaino completion/signature/hover API table for sofia-complete.js.
/* global window */
'use strict';

(function () {
  const p = (name, type, optional = false) => ({ name, type, optional });
  const fn = (params, doc, returns = null) => ({ params, rest: false, doc, returns });

  function buildChainoModules() {
    const chainoBaseMethods = {
      getAddr: fn([], '보드/노드 I²C 주소 반환 (0=로컬 마스터, 0x08..0x77=원격 슬레이브)', 'num'),
      setAddr: fn([p('newAddr', 'num')], 'I²C 주소(0x08..0x77)를 Flash에 저장 (다음 리셋 시 적용)'),
      isLocal: fn([], '로컬 마스터 보드이면 true, 원격 슬레이브이면 false', 'bool'),
      who: fn([], "보드/모듈 식별 문자열 반환 (예: 'Chaino_Pico', 'Chaino_Oled')", 'str'),
      getVersion: fn([], "펌웨어 버전 문자열 반환 (예: '0.9.2')", 'str'),
      ping: fn([], '보드 연결 상태 확인 (true/false)', 'bool'),
      tempC: fn([], 'RP2040 온칩 온도(°C) 반환', 'num'),
      close: fn([], '보드 핸들 닫기'),
    };

    const rppBoardMethods = Object.assign({}, chainoBaseMethods, {
      Pin: fn(
        [p('pin', 'num')],
        'GPIO 핀 객체 생성 (기본 입력 상태; .setOutput() / .setInput(PULL_UP) 체이닝 가능)',
        'rpp.Pin',
      ),
      Adc: fn([p('pin', 'num')], 'ADC 입력 객체 생성 (Pico GP26..28, OLED GP26..29)', 'rpp.Adc'),
      Pwm: fn([p('pin', 'num'), p('freq', 'num', true)], 'PWM 출력 객체 생성 (기본 주파수 1000 Hz)', 'rpp.Pwm'),
      Neopixel: fn(
        [p('pin', 'num'), p('count', 'num'), p('order', 'num', true)],
        'NeoPixel LED 스트립 객체 생성 (기본 색순서: rpp.GRB, 명시적 show() 방식)',
        'rpp.Neopixel',
      ),
      Tone: fn([p('pin', 'num')], '부저/음정 재생 Tone 객체 생성 (해당 PWM 슬라이스 독점)', 'rpp.Tone'),
    });

    const pinConstants = {
      PULL_UP: { type: 'num', doc: 'Pin.setInput 내부 풀업 저항 활성화 (2)' },
      PULL_DOWN: { type: 'num', doc: 'Pin.setInput 내부 풀다운 저항 활성화 (3)' },
      RISING: { type: 'num', doc: 'Pin.onChange 상승 에지 트리거 (LOW→HIGH, 8)' },
      FALLING: { type: 'num', doc: 'Pin.onChange 하강 에지 트리거 (HIGH→LOW, 4)' },
    };

    const neoConstants = {
      GRB: { type: 'num', doc: 'NeoPixel 색순서 GRB (10, 기본값)' },
      RGB: { type: 'num', doc: 'NeoPixel 색순서 RGB (11)' },
      GRBW: { type: 'num', doc: 'NeoPixel 색순서 GRBW (12)' },
      RGBW: { type: 'num', doc: 'NeoPixel 색순서 RGBW (13)' },
    };

    const gpioConstants = Object.assign({}, pinConstants, neoConstants);

    const chainoMod = {
      importable: true,
      prefix: 'ch',
      functions: {
        sleep: fn([p('ms', 'num')], 'ms 밀리초 대기 (µs 정밀도, 0.5 등 소수 ms 지원; 대기 중 Pin.onChange·OLED·STOP 처리)'),
        poll: fn([], '대기 없이 쌓인 로컬 Pin.onChange 콜백 즉시 처리'),
        millis: fn([], '부팅 이후 경과 시간(실수 ms, µs 정밀도)', 'num'),
        memUsed: fn([], '현재 Sofia VM 사용 메모리(bytes)', 'num'),
        onDeviceExit: fn([p('fnOrId', 'any')], '드라이버용 정리 함수 등록 및 해제. 사용자 종료 훅과 별도로 최대 32개, 총 150ms', 'num'),
        onExit: fn([p('fnOrId', 'any')], '프로그램 종료 직전 역순(LIFO)으로 실행할 정리 함수 등록 (반환 ID를 다시 전달하면 해제)', 'num'),
        note: fn([p('name', 'str')], "음이름을 주파수(Hz)로 변환 (예: 'C4', 'A4', '도', '솔#5')", 'num'),
        scan: fn([], 'I²C1 체인(0x08..0x77) 스캔 후 응답한 슬레이브 주소 리스트 반환', 'list'),
      },
      constants: {},
      classes: {
        Chaino: {
          parent: null,
          doc: 'Chaino 보드/노드 공통 기반 클래스 (addr 생략 또는 0=로컬, 0x08..0x77=원격 I²C 슬레이브)',
          init: fn([p('addr', 'num', true)], 'Chaino 보드 핸들 생성 (0=로컬, 0x08..0x77=원격 슬레이브)'),
          methods: chainoBaseMethods,
        },
      },
    };

    const rppMod = {
      importable: true,
      prefix: 'rpp',
      functions: {},
      constants: Object.assign({}, gpioConstants),
      classes: {
        Pin: {
          parent: 'Pin',
          doc: '로컬·원격 GPIO 핀 객체. rp.Pin(pin)으로 생성',
          init: fn([p('board', 'obj'), p('pin', 'num')], 'Pin 객체 생성 (기본 입력 상태)'),
          methods: {
            read: fn([], '현재 핀 디지털 상태 읽기 (true=HIGH, false=LOW)', 'bool'),
            write: fn([p('value', 'bool')], '핀 디지털 출력 설정 (true=HIGH, false=LOW)'),
            toggle: fn([], '출력 핀 상태 반전'),
            setOutput: fn([p('initialOut', 'bool', true)], '핀을 출력 모드로 설정하고 self 반환 (initialOut 생략 시 LOW)', 'Pin'),
            setInput: fn([p('pull', 'num', true)], '핀을 입력 모드로 설정하고 self 반환 (PULL_UP, PULL_DOWN, 생략 시 풀 없음)', 'Pin'),
            getMode: fn([], "현재 핀 모드 문자열 반환 ('output', 'input', 'input_pull_up', 'input_pull_down')", 'str'),
            onChange: fn(
              [p('fn', 'func', true), p('edge', 'num', true)],
              '로컬 핀 인터럽트 콜백 등록 후 self 반환 (원격 핀 미지원)',
              'Pin',
            ),
            close: fn([], '핀 자원 해제'),
          },
        },
        Adc: {
          parent: 'Adc',
          doc: '로컬·원격 보드용 아날로그 입력 ADC (rp.Adc(pin); Pico: GP26..28)',
          init: fn([p('board', 'obj'), p('pin', 'num')], 'Adc 객체 생성'),
          methods: {
            read: fn([], '정규화된 아날로그 값 읽기 (0.0 .. 1.0)', 'num'),
            close: fn([], 'ADC 자원 해제'),
          },
        },
        Pwm: {
          parent: 'Pwm',
          doc: '로컬·원격 보드용 PWM 출력 (rp.Pwm(pin, freq))',
          init: fn([p('board', 'obj'), p('pin', 'num'), p('freq', 'num', true)], 'Pwm 객체 생성'),
          methods: {
            setDuty: fn([p('duty', 'num')], '듀티 사이클 설정 (0.0 .. 1.0)'),
            getDuty: fn([], '현재 듀티 사이클 반환 (0.0 .. 1.0)', 'num'),
            setFreq: fn([p('hz', 'num')], 'PWM 주파수 설정 (8 .. 1,000,000 Hz)'),
            getFreq: fn([], '현재 PWM 주파수(Hz) 반환', 'num'),
            close: fn([], 'PWM 출력 해제'),
          },
        },
        Neopixel: {
          parent: null,
          doc: '로컬·원격 보드용 WS2812/NeoPixel LED 제어 (rp.Neopixel(pin, count), 로컬 1..256개, 원격 1..8개)',
          init: fn([p('board', 'obj'), p('pin', 'num'), p('count', 'num'), p('order', 'num', true)], 'Neopixel 객체 생성'),
          methods: {
            set: fn([p('idx', 'num'), p('r', 'num'), p('g', 'num'), p('b', 'num'), p('w', 'num', true)], 'idx번 LED 색상 설정 후 self 반환 (0..255)', 'rpp.Neopixel'),
            get: fn([p('idx', 'num')], 'idx번 LED 색상 리스트 반환', 'list'),
            fill: fn([p('r', 'num'), p('g', 'num'), p('b', 'num'), p('w', 'num', true)], '모든 LED를 지정 색으로 채운 뒤 self 반환', 'rpp.Neopixel'),
            setBrightness: fn([p('brightness', 'num')], '전체 밝기 설정 후 self 반환 (0.0 .. 1.0)', 'rpp.Neopixel'),
            getBrightness: fn([], '현재 밝기 반환 (0.0 .. 1.0)', 'num'),
            getCount: fn([], 'LED 개수 반환', 'num'),
            show: fn([], '설정한 색상을 실제 LED 스트립으로 전송하고 self 반환', 'rpp.Neopixel'),
            close: fn([], 'LED 소등 및 자원 해제'),
          },
        },
        Tone: {
          parent: 'Tone',
          doc: '로컬·원격 보드용 피에조 부저 / 음정 재생기 (rp.Tone(pin), 20..20,000 Hz)',
          init: fn([p('board', 'obj'), p('pin', 'num')], 'Tone 객체 생성'),
          methods: {
            play: fn([p('hz', 'num'), p('ms', 'num', true)], '지정 주파수(Hz) 재생 (ms 지정 시 하드웨어 알람으로 자동 정지)'),
            stop: fn([], '재생 즉시 정지'),
            close: fn([], '알람 및 PWM 슬라이스 회수'),
          },
        },
      },
    };

    const rpicoClass = {
      parent: 'chaino.Chaino',
      doc: '전역 I/O 핸들. Rpico()는 현재 보드, Rpico(addr)는 I²C1의 원격 Pico를 제어합니다.',
      init: fn([p('addr', 'num', true)], '주소 생략 시 로컬, 0x08..0x77은 원격 슬레이브. Rpico(0)은 오류입니다.'),
      methods: rppBoardMethods,
    };

    const dispMethods = {
      setX: fn([p('x', 'num')], 'X 좌표 설정 (self 반환)'),
      getX: fn([], '현재 X 좌표 반환', 'num'),
      setY: fn([p('y', 'num')], 'Y 좌표 설정 (self 반환)'),
      getY: fn([], '현재 Y 좌표 반환', 'num'),
      setXY: fn([p('x', 'num'), p('y', 'num')], 'X, Y 좌표 동시 설정 (self 반환)'),
      setAnchor: fn([p('ax', 'num'), p('ay', 'num')], '기준점 비율 설정 (기본 0.5, 0.5)'),
      setAnchorX: fn([p('ax', 'num')], '가로 기준점 설정'),
      getAnchorX: fn([], '가로 기준점 반환', 'num'),
      setAnchorY: fn([p('ay', 'num')], '세로 기준점 설정'),
      getAnchorY: fn([], '세로 기준점 반환', 'num'),
      setRot: fn([p('deg', 'num')], '시계 방향 회전 각도(도) 설정'),
      getRot: fn([], '현재 회전 각도(도) 반환', 'num'),
      setScale: fn([p('s', 'num')], '가로/세로 배율 동시 설정'),
      setScaleX: fn([p('sx', 'num')], '가로 배율 설정 (음수=좌우 뒤집기)'),
      getScaleX: fn([], '가로 배율 반환', 'num'),
      setScaleY: fn([p('sy', 'num')], '세로 배율 설정 (음수=상하 뒤집기)'),
      getScaleY: fn([], '세로 배율 반환', 'num'),
      hide: fn([], '객체 숨기기 (self 반환)'),
      show: fn([], '객체 다시 보이기 (self 반환)'),
      isShown: fn([], '표시 상태 반환', 'bool'),
      toFront: fn([], '그리기 순서 맨 위로 이동'),
      toBack: fn([], '그리기 순서 맨 아래로 이동'),
      remove: fn([], '화면에서 제거하고 슬롯 해제'),
      setDx: fn([p('vx', 'num')], '초당 X 이동 속도 설정 (OLED 내부 FPS 자동 실행)'),
      getDx: fn([], '초당 X 이동 속도 반환', 'num'),
      setDy: fn([p('vy', 'num')], '초당 Y 이동 속도 설정 (OLED 내부 FPS 자동 실행)'),
      getDy: fn([], '초당 Y 이동 속도 반환', 'num'),
      setDrot: fn([p('vrot', 'num')], '초당 회전 속도(도/초) 설정'),
      getDrot: fn([], '초당 회전 속도 반환', 'num'),
      stopMove: fn([], 'dx, dy, drot 모두 0으로 정지'),
      blink: fn([p('secs', 'num'), p('count', 'num', true)], 'secs 주기로 깜빡이기 (count 생략=1회, math.HUGE=무한)'),
      stopBlink: fn([], '깜빡임 정지'),
    };

    const shapeMethods = Object.assign({}, dispMethods, {
      setColor: fn([p('color', 'any')], '채움 색 설정 (1/true=흰색, 0/false=검정, nil=채우지 않음)'),
      getColor: fn([], '채움 색 반환 (1, 0, nil)'),
      setLineColor: fn([p('color', 'any')], '테두리 색 설정 (안쪽 테두리)'),
      getLineColor: fn([], '테두리 색 반환'),
      setLineWidth: fn([p('w', 'num')], '테두리 두께 설정 (1..8)'),
      getLineWidth: fn([], '테두리 두께 반환', 'num'),
      getWidth: fn([], '도형 너비 반환', 'num'),
      getHeight: fn([], '도형 높이 반환', 'num'),
      setPoints: fn([p('points', 'list')], '커스텀 Shape 꼭짓점 목록 설정 (3..12개)'),
      getPoints: fn([], '커스텀 Shape 꼭짓점 목록 반환', 'list'),
    });

    const oledBoardMethods = Object.assign({}, chainoBaseMethods, {
      width: fn([], 'OLED 화면 너비 (128)', 'num'),
      height: fn([], 'OLED 화면 높이 (64)', 'num'),
      setFps: fn([p('fps', 'num')], '내부 고정 갱신 FPS 설정 (0..60, 기본 30)'),
      getFps: fn([], '현재 설정된 FPS 반환', 'num'),
      setBg: fn([p('color', 'any')], '배경색 설정 (0=검정, 1=흰색)'),
      getBg: fn([], '현재 배경색 반환', 'num'),
      setContrast: fn([p('ratio', 'num')], '화면 밝기 설정 (0.0 .. 1.0)'),
      setInvert: fn([p('on', 'bool')], '화면 반전 설정'),
      setRotation: fn([p('deg', 'num')], '화면 회전 설정 (0 또는 180)'),
      setPower: fn([p('on', 'bool')], '디스플레이 전원 ON/OFF'),
      freeze: fn([p('on', 'bool')], '일괄 수정 중 렌더링 일시 중지 (false 시 기준 시각 재설정)'),
      refresh: fn([], '이 화면의 변경 사항을 즉시 그려 전송합니다.'),
      flush: fn([], 'refresh()와 동일한 즉시 갱신'),
      clear: fn([], '등록된 모든 Display 객체 제거'),
      getCount: fn([], '현재 활성 Display 객체 수 반환', 'num'),
      Rect: fn([p('w', 'num'), p('h', 'num'), p('color', 'any', true)], '사각형 Display 객체 생성', 'oled.Rect'),
      Circle: fn([p('r', 'num'), p('color', 'any', true)], '원 Display 객체 생성', 'oled.Circle'),
      RoundRect: fn([p('w', 'num'), p('h', 'num'), p('color', 'any', true)], '둥근 사각형 Display 객체 생성', 'oled.RoundRect'),
      Polygon: fn([p('r', 'num'), p('sides', 'num'), p('color', 'any', true)], '정다각형 Display 객체 생성 (3..12변)', 'oled.Polygon'),
      Shape: fn([p('points', 'list'), p('color', 'any', true)], '꼭짓점 커스텀 도형 생성', 'oled.Shape'),
      Line: fn([p('x1', 'num'), p('y1', 'num'), p('x2', 'num'), p('y2', 'num'), p('color', 'any', true)], '선 Display 객체 생성', 'oled.Line'),
      Text: fn([p('s', 'str'), p('color', 'any', true)], '문자열 Display 객체 생성', 'oled.Text'),
      DotMap: fn([p('rowsOrW', 'any'), p('h', 'num', true)], '1비트(+투명) 점 그림 객체 생성 (최대 32x32)', 'oled.DotMap'),
      Group: fn([], '여러 Display 객체를 묶는 Group 객체 생성', 'oled.Group'),
    });

    const oledMod = {
      importable: true,
      prefix: 'oled',
      functions: {},
      constants: {
        ON: { type: 'num', doc: 'OLED 픽셀 켜짐 / 흰색 (1)' },
        OFF: { type: 'num', doc: 'OLED 픽셀 꺼짐 / 검정 (0)' },
      },
      classes: {
        Oled: {
          parent: 'chaino.Chaino',
          doc: '1.3" SPI OLED 모듈 보드 + 고정 FPS 장면 컨테이너',
          init: fn([p('addr', 'num', true)], 'Oled()는 로컬 OLED, Oled(addr)는 원격 화면. 주소 0은 로컬 호환용입니다.'),
          methods: oledBoardMethods,
        },
        Display: {
          parent: null,
          doc: '모든 OLED 표시 객체의 공통 부모 (직접 생성 불가, isObj 검사 가능)',
          init: fn([], '직접 생성 불가'),
          methods: dispMethods,
        },
        Shape: {
          parent: 'oled.Display',
          doc: '도형 공통 부모 및 커스텀 꼭짓점 도형 (3..12점)',
          init: fn([p('oled', 'obj'), p('points', 'list'), p('color', 'any', true)], 'Shape 객체 생성'),
          methods: shapeMethods,
        },
        Rect: {
          parent: 'oled.Shape',
          doc: '사각형 도형',
          init: fn([p('oled', 'obj'), p('w', 'num'), p('h', 'num'), p('color', 'any', true)], 'Rect 객체 생성'),
          methods: Object.assign({}, shapeMethods, {
            setWidth: fn([p('w', 'num')], '가로 크기 설정'),
            setHeight: fn([p('h', 'num')], '세로 크기 설정'),
          }),
        },
        Circle: {
          parent: 'oled.Shape',
          doc: '원 도형',
          init: fn([p('oled', 'obj'), p('r', 'num'), p('color', 'any', true)], 'Circle 객체 생성'),
          methods: Object.assign({}, shapeMethods, {
            setRadius: fn([p('r', 'num')], '반지름 설정'),
            getRadius: fn([], '반지름 반환', 'num'),
          }),
        },
        RoundRect: {
          parent: 'oled.Shape',
          doc: '둥근 모서리 사각형 도형',
          init: fn([p('oled', 'obj'), p('w', 'num'), p('h', 'num'), p('color', 'any', true)], 'RoundRect 객체 생성'),
          methods: Object.assign({}, shapeMethods, {
            setWidth: fn([p('w', 'num')], '가로 크기 설정'),
            setHeight: fn([p('h', 'num')], '세로 크기 설정'),
            setCornerRadius: fn([p('r', 'num')], '모서리 반지름 설정'),
            getCornerRadius: fn([], '모서리 반지름 반환', 'num'),
          }),
        },
        Polygon: {
          parent: 'oled.Shape',
          doc: '정다각형 도형 (3..12변)',
          init: fn([p('oled', 'obj'), p('r', 'num'), p('sides', 'num'), p('color', 'any', true)], 'Polygon 객체 생성'),
          methods: Object.assign({}, shapeMethods, {
            setRadius: fn([p('r', 'num')], '반지름 설정'),
            getRadius: fn([], '반지름 반환', 'num'),
            setSides: fn([p('sides', 'num')], '변 개수 설정 (3..12)'),
            getSides: fn([], '변 개수 반환', 'num'),
          }),
        },
        Line: {
          parent: 'oled.Shape',
          doc: '직선 도형',
          init: fn([p('oled', 'obj'), p('x1', 'num'), p('y1', 'num'), p('x2', 'num'), p('y2', 'num'), p('color', 'any', true)], 'Line 객체 생성'),
          methods: Object.assign({}, shapeMethods, {
            setFrom: fn([p('x1', 'num'), p('y1', 'num')], '시작점 설정'),
            setTo: fn([p('x2', 'num'), p('y2', 'num')], '끝점 설정'),
          }),
        },
        Text: {
          parent: 'oled.Display',
          doc: '텍스트 표시 객체 (5x7 ASCII, 배수 확대, 줄바꿈)',
          init: fn([p('oled', 'obj'), p('s', 'str'), p('color', 'any', true)], 'Text 객체 생성'),
          methods: Object.assign({}, dispMethods, {
            setText: fn([p('s', 'str')], '표시 문자열 설정'),
            getText: fn([], '현재 문자열 반환', 'str'),
            setColor: fn([p('color', 'any')], '글자 색 설정'),
            getColor: fn([], '글자 색 반환'),
            setFont: fn([p('name', 'str'), p('size', 'num', true)], "글꼴 설정 ('basic')"),
            getFont: fn([], '글꼴 이름 반환', 'str'),
            setFontSize: fn([p('size', 'num')], '글꼴 크기 설정 (8의 배수: 8..48)'),
            getFontSize: fn([], '글꼴 크기 반환', 'num'),
            setWidth: fn([p('w', 'num', true)], '줄바꿈 너비 설정 (생략 시 해제)'),
            setLineSpacing: fn([p('px', 'num')], '줄 간격 추가 픽셀 설정'),
            getLineSpacing: fn([], '줄 간격 반환', 'num'),
            getWidth: fn([], '측정된 글 너비 반환', 'num'),
            getHeight: fn([], '측정된 글 높이 반환', 'num'),
          }),
        },
        DotMap: {
          parent: 'oled.Display',
          doc: '1비트(+투명) 픽셀 스프라이트/아이콘 (최대 32x32)',
          init: fn([p('oled', 'obj'), p('rowsOrW', 'any'), p('h', 'num', true)], 'DotMap 객체 생성'),
          methods: Object.assign({}, dispMethods, {
            point: fn([p('x', 'num'), p('y', 'num'), p('color', 'any')], '점 하나 설정 (1/0/nil)'),
            getPoint: fn([p('x', 'num'), p('y', 'num')], '점 색 조회 (1/0/nil)'),
            clear: fn([p('color', 'any', true)], '모든 점 초기화 (기본 nil)'),
            getWidth: fn([], '가로 크기 반환', 'num'),
            getHeight: fn([], '세로 크기 반환', 'num'),
          }),
        },
        Group: {
          parent: 'oled.Display',
          doc: '여러 Display 객체를 묶어 이동·회전·숨김 제어',
          init: fn([p('oled', 'obj')], 'Group 객체 생성'),
          methods: Object.assign({}, dispMethods, {
            add: fn([p('obj', 'obj')], '객체를 그룹에 추가 (로컬 좌표 0,0으로 이동)'),
            clear: fn([], '그룹 안의 모든 자식 제거'),
            getChild: fn([p('idx', 'num')], 'idx번째 자식 반환 (0부터)'),
            getNumChildren: fn([], '자식 개수 반환', 'num'),
          }),
        },
      },
    };

    chainoMod.classes.Oled = oledMod.classes.Oled;

    const libNeopixelMod = {
      importable: true,
      prefix: 'np',
      functions: {},
      constants: Object.assign({}, neoConstants),
      classes: {
        Neopixel: {
          parent: null,
          doc: 'PIO1 기반 WS2812/SK6812 RGB·RGBW LED 드라이버 (1..256개)',
          init: fn([p('pin', 'num'), p('count', 'num'), p('order', 'num', true)], 'Neopixel 객체 생성 (기본 색순서: np.GRB)'),
          methods: {
            set: fn([p('idx', 'num'), p('r', 'num'), p('g', 'num'), p('b', 'num'), p('w', 'num', true)], 'idx번 LED 색상 설정 후 self 반환 (0..255)', 'lib.neopixel.Neopixel'),
            get: fn([p('idx', 'num')], 'idx번 LED 원본 색상 리스트 반환', 'list'),
            fill: fn([p('r', 'num'), p('g', 'num'), p('b', 'num'), p('w', 'num', true)], '모든 LED를 지정 색으로 채운 뒤 self 반환', 'lib.neopixel.Neopixel'),
            setBrightness: fn([p('val', 'num')], '전체 밝기 배율 설정 후 self 반환 (0.0..1.0)', 'lib.neopixel.Neopixel'),
            getBrightness: fn([], '현재 밝기 배율 반환 (0.0..1.0)', 'num'),
            getCount: fn([], 'LED 개수 반환', 'num'),
            show: fn([], '버퍼 색상을 스트립으로 전송하고 self 반환', 'lib.neopixel.Neopixel'),
            close: fn([], 'LED 소등 및 PIO/핀 자원 해제'),
          },
        },
      },
    };

    const libServoMod = {
      importable: true,
      prefix: 'sv',
      functions: {},
      constants: {},
      classes: {
        Servo: {
          parent: null,
          doc: '50 Hz PWM 기반 RC 서보 모터 드라이버',
          init: fn([p('pin', 'num'), p('minUs', 'num', true), p('maxUs', 'num', true), p('maxAngle', 'num', true)], 'Servo 객체 생성 (기본 500..2500 us, 180도)'),
          methods: {
            setAngle: fn([p('deg', 'num')], '서보 목표 각도(도) 설정'),
            getAngle: fn([], '현재 설정된 각도(도) 반환', 'num'),
            setPulseUs: fn([p('us', 'num')], '펄스 폭(µs) 직접 지정'),
            close: fn([], 'PWM 출력 정지 및 핀 해제'),
          },
        },
      },
    };

    const libUltrasonicMod = {
      importable: true,
      prefix: 'us',
      functions: {},
      constants: {},
      classes: {
        Ultrasonic: {
          parent: null,
          doc: 'PIO1 기반 HC-SR04 / HC-SR04P 초음파 거리 센서 드라이버 (1 µs 분해능)',
          init: fn([p('trigPin', 'num'), p('echoPin', 'num')], 'Ultrasonic 객체 생성 (TRIG 출력 핀, ECHO 입력 핀)'),
          methods: {
            readUs: fn([p('timeoutMs', 'num', true)], '에코 왕복 펄스 폭(µs) 측정 (타임아웃 시 nil, 기본 30 ms)', 'num'),
            readCm: fn([p('timeoutMs', 'num', true), p('tempC', 'num', true)], '거리(cm) 측정 (온도 보정 기본 20°C, 타임아웃 시 nil)', 'num'),
            readMm: fn([p('timeoutMs', 'num', true), p('tempC', 'num', true)], '거리(mm) 측정 (온도 보정 기본 20°C, 타임아웃 시 nil)', 'num'),
            readMedianCm: fn(
              [p('samples', 'num', true), p('timeoutMs', 'num', true), p('tempC', 'num', true), p('intervalMs', 'num', true)],
              '여러 회 측정의 중앙값 거리(cm) 반환 (기본 3회, 간격 60 ms)',
              'num',
            ),
            close: fn([], 'PIO 상태머신 및 핀 자원 해제'),
          },
        },
      },
    };

    const libDhtMod = {
      importable: true,
      prefix: 'dht',
      functions: {
        decode: fn(
          [p('b0', 'num'), p('b1', 'num'), p('b2', 'num'), p('b3', 'num'), p('b4', 'num'), p('model', 'num', true)],
          '원시 5바이트 DHT 프레임을 검증·디코딩 ({ tempC, humidity } 또는 바이트·체크섬 오류 시 nil)',
          'dict',
        ),
      },
      constants: {
        DHT11: { type: 'num', doc: 'DHT11 온습도 센서 모델 (11)' },
        DHT22: { type: 'num', doc: 'DHT22 온습도 센서 모델 (22)' },
        AM2302: { type: 'num', doc: 'AM2302(DHT22 호환) 온습도 센서 모델 (22)' },
      },
      classes: {
        Dht: {
          parent: null,
          doc: 'PIO1 기반 DHT11 / DHT22(AM2302) 단일선 온습도 센서 드라이버',
          init: fn([p('pin', 'num'), p('model', 'num', true)], 'Dht 객체 생성 (기본 모델: dht.DHT11)'),
          methods: {
            read: fn([p('timeoutMs', 'num', true)], '온도(°C)와 습도(%) 읽기 ({ tempC, humidity } 또는 실패 시 nil)', 'dict'),
            readTempC: fn([p('timeoutMs', 'num', true)], '온도(°C)만 읽기 (실패 시 nil)', 'num'),
            readHumidity: fn([p('timeoutMs', 'num', true)], '상대습도(%)만 읽기 (실패 시 nil)', 'num'),
            getModel: fn([], '설정된 센서 모델(11 또는 22) 반환', 'num'),
            getLastError: fn([], "마지막 read() 실패 원인 반환 (nil, 'timeout', 'checksum')", 'str'),
            close: fn([], '데이터 핀 릴리스 및 PIO 자원 해제'),
          },
        },
      },
    };

    const libMpu6050Mod = {
      importable: true,
      prefix: 'imu',
      functions: {},
      constants: {
        ADDR_DEFAULT: { type: 'num', doc: '기본 I²C 주소 (AD0=LOW, 0x68)' },
        ADDR_ALT: { type: 'num', doc: '보조 I²C 주소 (AD0=HIGH, 0x69)' },
        ACCEL_2G: { type: 'num', doc: '가속도 측정 범위 ±2 g (0)' },
        ACCEL_4G: { type: 'num', doc: '가속도 측정 범위 ±4 g (1)' },
        ACCEL_8G: { type: 'num', doc: '가속도 측정 범위 ±8 g (2)' },
        ACCEL_16G: { type: 'num', doc: '가속도 측정 범위 ±16 g (3)' },
        GYRO_250: { type: 'num', doc: '자이로 측정 범위 ±250 °/s (0)' },
        GYRO_500: { type: 'num', doc: '자이로 측정 범위 ±500 °/s (1)' },
        GYRO_1000: { type: 'num', doc: '자이로 측정 범위 ±1000 °/s (2)' },
        GYRO_2000: { type: 'num', doc: '자이로 측정 범위 ±2000 °/s (3)' },
      },
      classes: {
        Mpu6050: {
          parent: null,
          doc: 'I²C0 기반 MPU-6050 6축 IMU(3축 가속도 + 3축 자이로 + 온도) 드라이버',
          init: fn(
            [p('i2cOrSda', 'any'), p('sclOrAddr', 'num', true), p('addr', 'num', true), p('freq', 'num', true)],
            'Mpu6050(i2c [, addr]) 또는 Mpu6050(sda, scl [, addr [, freq]]) — 주소 0x68/0x69, WHO_AM_I 0x68 확인 후 초기화',
          ),
          methods: {
            whoAmI: fn([], 'WHO_AM_I 레지스터(0x75) 값 반환 (정품 0x68)', 'num'),
            setAccelRange: fn([p('range', 'num')], '가속도 범위 설정(ACCEL_2G..ACCEL_16G) 후 self 반환', 'lib.mpu6050.Mpu6050'),
            getAccelRange: fn([], '현재 가속도 범위 상수(0..3) 반환', 'num'),
            setGyroRange: fn([p('range', 'num')], '자이로 범위 설정(GYRO_250..GYRO_2000) 후 self 반환', 'lib.mpu6050.Mpu6050'),
            getGyroRange: fn([], '현재 자이로 범위 상수(0..3) 반환', 'num'),
            setDlpf: fn([p('mode', 'num')], '디지털 저역통과 필터(DLPF 0..6) 설정 후 self 반환', 'lib.mpu6050.Mpu6050'),
            setSampleRateDiv: fn([p('div', 'num')], '샘플레이트 분주(0..255) 설정 후 self 반환', 'lib.mpu6050.Mpu6050'),
            setSleep: fn([p('enable', 'bool')], '절전 슬립 모드 설정(true/false) 후 self 반환', 'lib.mpu6050.Mpu6050'),
            readAccel: fn([], '3축 가속도(g) 읽기: { x, y, z }', 'dict'),
            readGyro: fn([], '3축 각속도(°/s) 읽기: { x, y, z }', 'dict'),
            readTempC: fn([], '센서 내부 온도(°C) 읽기', 'num'),
            readAll: fn([], '가속도·자이로·온도 14B 일괄 읽기: { ax, ay, az, gx, gy, gz, tempC }', 'dict'),
            readAngles: fn([], '가속도 기반 정적 기울기 각도(도) 계산: { roll, pitch }', 'dict'),
            calibrate: fn(
              [p('samples', 'num', true), p('intervalMs', 'num', true)],
              '정지 상태에서 자이로 영점 오프셋 보정 후 { gx, gy, gz } 반환 (기본 50회)',
              'dict',
            ),
            close: fn([], '자원 해제 (직접 연 I2c는 닫고, 외부 전달 I2c는 유지)'),
          },
        },
      },
    };

    return {
      chaino: chainoMod,
      rpp: rppMod,
      oled: oledMod,
      rpicoClass,
      libs: {
        'lib.neopixel': libNeopixelMod,
        'lib.servo': libServoMod,
        'lib.ultrasonic': libUltrasonicMod,
        'lib.dht': libDhtMod,
        'lib.mpu6050': libMpu6050Mod,
      },
    };
  }

  function mergeWithStdlib(stdApi) {
    const api = JSON.parse(JSON.stringify(stdApi || { modules: {}, colon: {}, basic: {}, globals: {}, classes: {} }));
    api.modules = api.modules || {};
    api.basic = api.basic || {};
    api.globals = api.globals || {};
    api.classes = api.classes || {};
    const mods = buildChainoModules();
    api.modules.chaino = mods.chaino;
    api.modules.rpp = mods.rpp;
    api.modules.oled = mods.oled;
    Object.assign(api.modules, mods.libs);
    for (const name of ['sleep', 'poll', 'millis', 'memUsed', 'onExit', 'scan']) {
      if (mods.chaino.functions[name]) {
        api.basic[name] = mods.chaino.functions[name];
      }
    }
    for (const name of ['PULL_UP', 'PULL_DOWN', 'RISING', 'FALLING']) {
      if (mods.rpp.constants[name]) {
        api.globals[name] = Object.assign({ kind: 'constant' }, mods.rpp.constants[name]);
      }
    }
    api.classes.Rpico = mods.rpicoClass;
    const oledMethods = mods.oled.classes.Oled.methods;
    for (const [name, cls] of Object.entries(mods.oled.classes)) {
      if (name === 'Oled') continue;
      api.classes[name] = { ...cls, parent: cls.parent?.replace(/^oled\./, '') || null,
        doc: '[OLED Master] ' + cls.doc, init: oledMethods[name] || cls.init };
    }
    for (const name of ['width','height','setFps','getFps','setBg','getBg','setContrast',
      'setInvert','setRotation','setPower','freeze','clear','getCount','refresh']) {
      const fnInfo = oledMethods[name];
      api.basic[name] = { ...fnInfo, doc: '[OLED Master] ' + fnInfo.doc };
    }
    api.classes.Neopixel = { ...mods.rpp.classes.Neopixel, doc: '[OLED Master] 로컬 LED 제어',
      init: fn([p('pin', 'num'), p('count', 'num'), p('order', 'num', true)], '로컬 Neopixel 생성') };
    api.classes.Pin = {
      parent: null,
      doc: '로컬 보드 GPIO 디지털 입출력 핀 (import 없이 사용; .setOutput() / .setInput() 체이닝)',
      init: fn([p('pin', 'num')], '로컬 GPIO 핀 객체 생성 (기본 입력 상태)'),
      methods: mods.rpp.classes.Pin.methods,
    };
    api.classes.Adc = {
      parent: null,
      doc: '로컬 보드 아날로그 입력 ADC (Pico: GP26..28, OLED: GP26..29, import 없이 사용)',
      init: fn([p('pin', 'num')], '로컬 ADC 객체 생성'),
      methods: mods.rpp.classes.Adc.methods,
    };
    api.classes.Pwm = {
      parent: null,
      doc: '로컬 보드 PWM 펄스 폭 변조 출력 (기본 1000 Hz, import 없이 사용)',
      init: fn([p('pin', 'num'), p('freq', 'num', true)], '로컬 PWM 객체 생성 (기본 주파수 1000 Hz)'),
      methods: mods.rpp.classes.Pwm.methods,
    };
    api.classes.Tone = {
      parent: null,
      doc: '로컬 보드 피에조 부저 / 음정 재생기 (20..20,000 Hz, import 없이 사용)',
      init: fn([p('pin', 'num')], '로컬 Tone 객체 생성'),
      methods: mods.rpp.classes.Tone.methods,
    };
    api.classes.I2c = {
      parent: null,
      doc: '로컬 보드 사용자 I²C0 마스터 버스 (i2c1 GP2/3은 Chaino 체인 전용 예약)',
      init: fn([p('sda', 'num'), p('scl', 'num'), p('freq', 'num', true)], 'I²C0 마스터 생성 (기본 100,000 Hz, 10k..1M Hz)'),
      methods: {
        scan: fn([], 'I²C0 버스(0x08..0x77) 스캔 후 응답 주소 리스트 반환', 'list'),
        write: fn([p('addr', 'num'), p('bytes', 'list')], '대상 주소로 바이트 리스트(1..512B) 전송', 'num'),
        read: fn([p('addr', 'num'), p('count', 'num')], '대상 주소에서 count 바이트(1..512B) 읽기', 'list'),
        writeRead: fn([p('addr', 'num'), p('txBytes', 'list'), p('rxCount', 'num')], 'repeated START로 쓰기 후 바로 읽기', 'list'),
        setFreq: fn([p('hz', 'num')], 'I²C0 통신 주파수 설정 (10,000..1,000,000 Hz)'),
        getFreq: fn([], '실제 적용된 I²C0 주파수(Hz) 반환', 'num'),
        close: fn([], 'I²C0 컨트롤러 및 핀 해제'),
      },
    };
    api.classes.Spi = {
      parent: null,
      doc: '로컬 보드 사용자 SPI0/SPI1 마스터 버스 (CS는 Pin으로 직접 제어, OLED 보드는 SPI1만 허용)',
      init: fn(
        [p('sck', 'num'), p('mosi', 'num', true), p('miso', 'num', true), p('freq', 'num', true), p('mode', 'num', true)],
        'SPI 마스터 생성 (기본 1,000,000 Hz, mode 0..3; mosi/miso 중 하나 nil 가능)',
      ),
      methods: {
        write: fn([p('bytes', 'list')], '바이트 리스트(1..1024B) 전송'),
        read: fn([p('count', 'num'), p('fillByte', 'num', true)], 'count 바이트(1..1024B) 읽기 (기본 채움 바이트 0)', 'list'),
        transfer: fn([p('bytes', 'list')], '풀듀플렉스 송수신 (동일 길이 바이트 리스트 반환)', 'list'),
        setFreq: fn([p('hz', 'num')], 'SPI 통신 주파수 설정 (2,000..25,000,000 Hz)'),
        getFreq: fn([], '실제 적용된 SPI 주파수(Hz) 반환', 'num'),
        close: fn([], 'SPI 컨트롤러 및 핀 해제'),
      },
    };
    api.classes.Uart = {
      parent: null,
      doc: '로컬 보드 사용자 UART0/UART1 (512B ISR RX 링 버퍼, 8N1)',
      init: fn([p('tx', 'num'), p('rx', 'num'), p('baud', 'num', true)], 'UART 생성 (기본 115200 bps, tx/rx 중 하나 nil 가능)'),
      methods: {
        write: fn([p('data', 'any')], '문자열(UTF-8) 또는 바이트 리스트(0..255) 전송', 'num'),
        available: fn([], '수신 링 버퍼에 대기 중인 바이트 수 반환', 'num'),
        read: fn([p('maxBytes', 'num', true), p('timeoutMs', 'num', true)], '원시 바이트 리스트 읽기 (타임아웃 시 {})', 'list'),
        readStr: fn([p('maxBytes', 'num', true), p('timeoutMs', 'num', true)], '완전한 UTF-8 문자열 읽기 (미완성 문자는 버퍼 보존)', 'str'),
        readLine: fn([p('timeoutMs', 'num', true)], '개행(\\n/\\r\\n)까지 한 줄 읽기 (타임아웃 시 nil, 미완성 바이트 보존)', 'str'),
        flush: fn([p('timeoutMs', 'num', true)], 'TX 송신 완료 대기'),
        clear: fn([], 'RX 수신 링 버퍼 비우기'),
        setBaud: fn([p('baud', 'num')], '전송 속도 설정 (300..3,000,000 bps)'),
        getBaud: fn([], '실제 적용된 전송 속도(bps) 반환', 'num'),
        getErrors: fn([p('clear', 'bool', true)], '오류 카운터 딕셔너리 반환 ({overflow, overrun, frame, parity, brk})', 'dict'),
        close: fn([], 'UART IRQ 해제 및 컨트롤러·핀 해제'),
      },
    };
    api.classes.Pio = {
      parent: null,
      doc: '로컬 보드 RP2040 PIO1 상태머신 래퍼 (프로그램 1..31워드, 동일 프로그램 자동 공유)',
      init: fn([p('program', 'list'), p('config', 'dict')], 'PIO1 상태머신 생성 (config: freq, wrapTarget, wrap, entry, outBase, sidesetBase, fifoJoin 등)'),
      methods: {
        start: fn([], 'PIO 상태머신 실행 시작'),
        stop: fn([], 'PIO 상태머신 일시 정지'),
        restart: fn([], 'FIFO 비움 + SM 리셋 + entry 주소로 PC 재설정'),
        setFreq: fn([p('hz', 'num')], 'PIO 상태머신 클럭 주파수(Hz) 설정'),
        getFreq: fn([], '실제 적용된 PIO 클럭 주파수(Hz) 반환', 'num'),
        put: fn([p('word', 'num'), p('timeoutMs', 'num', true)], 'TX FIFO에 32비트 워드 1개 푸시 (기본 타임아웃 250 ms)'),
        putAll: fn([p('words', 'list'), p('timeoutMs', 'num', true)], 'TX FIFO에 32비트 워드 리스트(최대 512개) 고속 일괄 푸시'),
        get: fn([p('timeoutMs', 'num', true)], 'RX FIFO에서 32비트 워드 팝 (타임아웃 시 nil)', 'num'),
        waitTxEmpty: fn([p('timeoutMs', 'num', true)], 'TX FIFO가 빌 때까지 대기'),
        txLevel: fn([], '현재 TX FIFO 워드 수 (0..8)', 'num'),
        rxLevel: fn([], '현재 RX FIFO 워드 수 (0..8)', 'num'),
        clearFifos: fn([], 'TX/RX FIFO 초기화'),
        exec: fn([p('insn', 'num')], '16비트 PIO 명령어 1개 즉시 실행 (JMP 주소 자동 재배치)'),
        close: fn([], 'PIO 상태머신 정지·해제 및 프로그램·출력 핀 회수'),
      },
    };
    return api;
  }

  window.ChainoApi = { buildChainoModules, mergeWithStdlib };
})();
