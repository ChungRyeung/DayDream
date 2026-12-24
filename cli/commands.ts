// The 32 owner command groups in v2.4 section 2.2. UI, flow and other
// additional shortcuts remain available through the full usage text.
export const commands = [
  ['daydream tui', '6', '터미널 실행 관리 · 비대화형은 사용법, --json은 상태 조회'],
  ['daydream up', '1A', '데몬 시작 · 4단계 원격은 별도 HTTPS 출처 필요'],
  ['daydream down', '1A', '데몬 종료 요청'],
  ['daydream doctor', '1A', '설치·로그인·권한 진단 · 2A부터 --skills'],
  ['daydream token rotate', '4', '대화형 확인 후 원격 연결 전체 회수'],
  ['daydream run', '1A', '전송 범위 확인 후 실행'],
  ['daydream ls', '1A', '실행과 미확인 요청 목록'],
  ['daydream watch', '1A', '실행별 상태와 문맥 조회'],
  ['daydream diff', '1A', '패치 조회 · 1B부터 --final'],
  ['daydream open', '2A', '직접 편집 사본만 열기'],
  ['daydream handoff', '2A', '수동 편집 결과 수집'],
  ['daydream proceed', '2B', '최소 성공 후 후보 합류'],
  ['daydream approve', '1B', '최종본 승인 후 적용'],
  ['daydream reject', '1B', '반려 · 2B부터 10초 내 철회'],
  ['daydream cancel', '1A', '선택 실행 취소'],
  ['daydream undo', '1B', '영수증 확인 후 완료된 변경 원복'],
  ['daydream gc', '1A', '정리 미리보기 · 1B부터 확인 후 정리'],
  ['daydream bot ls', '5', '개인 봇 목록'],
  ['daydream bot show', '5', '봇 업무와 규칙 조회'],
  ['daydream bot auto', '5', '규칙별 중지·재개·즉시 실행'],
  ['daydream hooks', '2A', '설정·실행 기록 조회와 훅 결정'],
  ['daydream recover', '1B', '미완료 기록 확인 후 복구'],
  ['daydream pair', '4', '대화형 일회용 QR과 기기 확인'],
  ['daydream decide', '1A', '검사·전송·훅 권한 확인'],
  ['daydream prepare', '1B', '최종본 준비와 재검증'],
  ['daydream send', '2A', '기존 세션에 지시'],
  ['daydream answer', '2A', '실행 질문 응답'],
  ['daydream pause', '2A', '신규 배정 일시 정지'],
  ['daydream resume', '2A', '권한 대조 후 재개'],
  ['daydream request', '1A', '요청 키로 접수 확인'],
  ['daydream export', '1A', '지정 위치로 내보내기 · 1B부터 백업'],
  ['daydream bot state', '5', '봇 전체 중지·재개'],
].map(([command, stage, purpose], i) => ({ number: i + 1, command, stage, purpose, authority: 'pc' }))
export const exits = [
  '성공 · 접수 여부와 완료 상태는 결과에서 확인',
  '실행·검증 오류 또는 확인 필요',
  '사용법·인수 오류',
  '검토·적용·원복 충돌',
  '권한·범위·인증 정책 위반',
  '데몬 연결 실패',
  '복구 필요 또는 프로젝트 잠금',
]
export const commandGuide = [
  'PC 소유자 관리 명령 · v2.4 · 최초 제공 단계',
  ...commands.map(
    (c) =>
      c.number.toString().padStart(2) +
      '  ' +
      c.stage.padEnd(2) +
      '  ' +
      c.command.padEnd(22) +
      ' ' +
      c.purpose,
  ),
  '추가 PC 명령',
  'daydream live     팀·캔버스 실시간 질문 조회, 개별·공통 답변과 보류',
  'daydream isolate  인계된 사본의 일회성 격리 에이전트·셸 실행',
  'daydream consult  PC에서 선택한 파일의 Gemini CLI·Antigravity 상담',
  '종료 코드',
  ...exits.map((description, i) => i + '  ' + description),
  '예전 daydream undo --recover는 실행하지 않습니다. 미완료 기록은 daydream recover <영수증 ID>로 확인하세요.',
].join('\n')
