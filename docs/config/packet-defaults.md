# Packet Defaults 스키마 작성법

`homenet_bridge.packet_defaults`는 모든 엔티티가 공통으로 사용하는 패킷 프레임 규칙과 시간 제어 값을 정의합니다. 헤더/푸터, 체크섬, 타임아웃을 한 번에 지정해 중복을 줄이고, 개별 엔티티 블록에서 필요할 때만 오버라이드합니다.

## 필드 목록
- `rx_header` / `tx_header`: 수신·송신 패킷 앞부분 식별 바이트 배열.
- `rx_footer` / `tx_footer`: 패킷 종료 시그널.
- `rx_checksum` / `tx_checksum`: 기본 1바이트 체크섬 계산기 (알고리즘 이름 문자열 또는 CEL 표현식).
- `rx_checksum2` / `tx_checksum2`: 이중(2바이트) 체크섬 계산기 (알고리즘 이름 문자열 또는 CEL 표현식).
- `rx_length`: 고정 길이 패킷일 때 전체 길이를 명시.
- `rx_min_length`: 최소 수신 길이. 이보다 짧은 패킷은 무시.
- `rx_max_length`: 최대 수신 길이. 이보다 긴 패킷은 무시.
- `rx_length_expr`: 동적 패킷 길이 계산을 위한 CEL 표현식(선택). 패킷에 패킷 길이 정보가 있는경우 성능향상에 도움이됩니다. 0을 반환하면 Checksum Sweep fallback.
- `rx_valid_headers`: 유효한 패킷 시작 바이트 목록(선택). 체크섬이 유효해도 첫 바이트가 이 목록에 없으면 패킷으로 인식하지 않음.
- `tx_delay`: 재전송 간격 대기 시간 (ms).
- `tx_retry_cnt`: 명령 전송 실패 시 재시도 횟수.
- `tx_timeout`: 명령 패킷 전송 후 응답 대기 시간 (ms).
- `tx_retry_backoff`: 재전송할 때마다 `tx_delay`에 곱하는 배수 (기본 `1` = 항상 같은 간격).
- `tx_idle_gap`: 매 전송(재전송 포함) 전에 버스가 이 시간 이상 조용해질 때까지 대기 (ms, 기본 `0` = 끔).
- `tx_idle_max_wait`: `tx_idle_gap` 대기의 상한 (ms, 기본 `1000`). 넘으면 그냥 전송.
- `tx_min_interval`: 한 명령이 끝난 뒤 다음 명령을 시작하기까지의 최소 간격 (ms, 기본 `0` = 끔).
- `tx_coalesce`: 큐에서 대기 중인 같은 엔티티·같은 종류의 명령을 최신 명령으로 교체 (기본 `false`).
- `rx_timeout`: 상태 패킷 수신 대기 시간 (ms).

## 전송 제어 파라미터 상세 (Transmission Control Parameters)

명령 패킷을 전송할 때 `tx_timeout`, `tx_retry_cnt`, `tx_delay`가 어떻게 상호작용하는지 설명합니다.

1. **tx_timeout (응답 대기 시간)**
   - 명령 패킷을 전송한 직후부터 응답(ACK 패킷 또는 상태 변경 이벤트)을 기다리는 최대 시간입니다.
   - 이 시간 내에 응답이 오지 않으면 해당 시도는 실패로 간주됩니다.
   - 기본값: `100ms`

2. **tx_retry_cnt (재시도 횟수)**
   - 최초 전송이 `tx_timeout`으로 인해 실패했을 때, 추가로 재시도할 횟수를 지정합니다.
   - 예를 들어 `tx_retry_cnt: 3`으로 설정하면, 최초 1회 + 재시도 3회 = **총 4회**까지 전송을 시도합니다.
   - 기본값: `5회`

3. **tx_delay (재전송 간격)**
   - 전송 실패가 확정된 후, 다음 재시도를 하기 전까지 대기하는 시간입니다.
   - 즉, `전송 -> (타임아웃) -> 실패 -> [tx_delay 대기] -> 재전송` 순서로 진행됩니다.
   - 기본값: `50ms`

4. **tx_retry_backoff (재전송 간격 배수)**
   - n번째 재전송 전 대기 시간은 `tx_delay × tx_retry_backoff^(n-1)`입니다.
   - 예: `tx_delay: 50ms`, `tx_retry_backoff: 2` → 50ms, 100ms, 200ms, ... 로 점점 길어집니다.
   - 응답하지 않는 장치에 재전송을 몰아서 퍼붓지 않게 해 줍니다. `1` 이상이어야 합니다.
   - 기본값: `1` (기존과 동일하게 항상 `tx_delay`)

> **참고**: `tx_delay`는 재전송 사이의 간격일 뿐, 서로 다른 명령 패킷 사이의 최소 간격(Inter-frame gap)을 의미하지는 않습니다. 명령 사이의 간격은 아래의 `tx_min_interval`, 버스가 조용할 때만 보내는 기능은 `tx_idle_gap`을 사용하세요.

> **늦은 응답 처리**: `tx_timeout`이 지난 뒤 `tx_delay` 대기 중(또는 재전송 전 `tx_idle_gap` 대기 중)에 응답(ACK 패킷 또는 상태 변경)이 도착하면, 재전송하지 않고 성공으로 처리합니다.

## 버스 안전 전송 옵션 (Bus-safety TX options)

월패드 버스(코맥스 등)나 삼성 NASA 같은 RS485 버스는 여러 장치가 함께 쓰는 **공유 버스**입니다. 월패드가 각 장치를 계속 폴링하는 중에 Homenet2MQTT가 아무 때나 명령 패킷을 끼워 넣으면 프레임이 서로 겹쳐 깨지고, 짧은 시간에 명령이 몰리면(예: 난방 여러 개를 한꺼번에 변경 + 재전송) 컨트롤러가 멈출 수도 있습니다. 아래 옵션은 이런 상황을 줄이기 위한 것으로, **모두 기본값이 꺼져 있어 설정하지 않으면 기존 동작과 완전히 같습니다.**

명령 하나가 처리되는 순서는 다음과 같습니다.

```
큐 대기 ─(tx_coalesce: 대기 중 같은 종류 명령은 최신 것으로 교체)
  → [tx_min_interval] 이전 명령 종료 후 최소 간격 대기
  → [tx_idle_gap] 버스가 조용해질 때까지 대기 (최대 tx_idle_max_wait)
  → 전송 → tx_timeout 동안 응답 대기
  → (응답 없음) tx_delay × tx_retry_backoff^(n-1) 대기
  → [tx_idle_gap] → 재전송 → ...
```

### `tx_idle_gap` / `tx_idle_max_wait` (버스 유휴 대기)

- 매 물리 전송 직전(재전송 포함)에 **마지막 수신 데이터 이후 `tx_idle_gap` ms 이상 아무것도 수신되지 않았는지** 확인하고, 아니면 조용해질 때까지 기다립니다.
- 수신 시각은 파싱된 패킷이 아니라 **시리얼/TCP에서 받은 원시 데이터 청크 기준**입니다. 따라서 아직 완성되지 않은 프레임(부분 프레임)도 "버스 사용 중"으로 취급합니다.
- 버스가 끝내 조용해지지 않으면 `tx_idle_max_wait`(기본 `1000ms`) 후에 그냥 전송하고 경고 로그(`tx_idle_max_wait`)를 남깁니다. 명령이 영원히 막히지는 않습니다.
- 값은 **프레임 하나의 전송 시간보다 길고, 월패드 폴링 사이의 휴지 구간보다 충분히 짧게** 잡습니다.
  - 1바이트 전송 시간 = (시작 1 + 데이터 8 + 패리티 + 정지 1) 비트 ÷ 보레이트
  - 9600bps 8N1: 10비트 → 약 1.04ms/바이트, 8바이트 프레임 ≈ 8.3ms
  - 9600bps 8E1: 11비트 → 약 1.15ms/바이트, 8바이트 프레임 ≈ 9.2ms, NASA 30바이트 프레임 ≈ 34ms

> [!WARNING]
> **EW11 등 TCP-시리얼 변환기 사용 시**: 변환기는 시리얼 바이트를 모아서(패킹) TCP 청크로 보냅니다. 그래서 Homenet2MQTT가 보는 수신 시각은 실제 버스 활동보다 **패킹 지연(EW11의 Gap Time 등) + 네트워크 지연만큼 늦습니다.** `tx_idle_gap`은 마지막 TCP 청크가 도착한 시각부터 계산되므로, 실제로는 `패킹 지연 + tx_idle_gap + 송신 네트워크 지연 + 프레임 전송 시간`이 버스 휴지 구간 안에 들어와야 합니다. 변환기의 패킹 지연(Gap Time)은 가능한 짧게(수 ms~10ms 정도) 설정하는 것을 권장하며, 측정된 휴지 구간이 짧다면 `tx_idle_gap`을 너무 크게 잡지 마세요.

### `tx_min_interval` (명령 간 최소 간격)

- 한 명령 작업이 **끝난 시점**(ACK 수신, 재시도 모두 실패, 또는 ACK가 필요 없는 raw 전송 완료)부터 같은 포트의 **다음 명령을 시작**하기까지 최소 이 시간만큼 기다립니다.
- 한꺼번에 많은 명령이 몰릴 때 장치가 하나씩 처리할 시간을 줍니다.
- 엔티티 블록의 `packet_defaults`에 같은 키를 쓰면 **그 엔티티의 명령을 시작하기 전** 간격으로 덮어씁니다. 예를 들어 난방만 1초 간격을 두려면:

```yaml
climate:
  - id: heater_1
    name: 거실 난방
    packet_defaults:
      tx_min_interval: 1s
```

### `tx_coalesce` (대기 중 명령 병합)

- 아직 **전송을 시작하지 않고 큐에서 대기 중인** 명령과 같은 엔티티·같은 종류의 새 명령이 들어오면, 대기 중인 명령의 패킷을 새 것으로 바꾸고 큐 위치는 그대로 유지합니다. (같은 엔티티의 다른 종류 명령이 그 뒤에 대기 중이면 순서가 뒤바뀌지 않도록 새 명령을 큐 끝으로 보냅니다.)
- 밀려난 이전 명령은 전송되지 않고 **성공으로 종료**(debug 로그 `superseded`)되므로 호출 측에서 오류가 나지 않습니다. 병합될 때마다 info 로그(`Coalesced queued command ...`)가 남습니다.
- 이미 전송을 시작한 명령, raw 패킷 전송(`send_packet` 등), 버튼 `press`, 이름에 `toggle`이 들어간 명령은 병합하지 않습니다. 같은 우선순위(일반/낮음) 큐 안에서만 병합합니다.
- 명령 종류 구분:

| 엔티티 | 같은 종류로 취급하는 명령 |
| :--- | :--- |
| climate | `off`/`heat`/`cool`/`auto`/`dry`/`fan_only` (모드), `temperature`, `fan_*`/`custom_fan` (팬 모드), `preset_*`/`custom_preset` (프리셋), `swing_*` (스윙) |
| light, switch, fan | `on`/`off` |
| valve, lock | `open`/`close`/`stop`, `lock`/`unlock` |
| fan | `speed`/`percentage`, `preset_mode` |
| light | `color_temp`/`color_temp_kelvin` |
| 그 외 | 같은 명령 이름끼리 (`brightness`, `position`, `number`, `option`, `text` 등) |

- 엔티티 블록의 `packet_defaults.tx_coalesce: false`로 특정 엔티티만 끌 수 있습니다.

### 권장값

| 버스 | `tx_idle_gap` | `tx_idle_max_wait` | `tx_min_interval` | `tx_coalesce` |
| :--- | :--- | :--- | :--- | :--- |
| 코맥스 월패드 (9600bps, 8바이트 고정 프레임) | `30ms` | `1000ms` (기본) | `300ms` | `true` |
| 삼성 NASA (9600bps 8E1, 가변 길이 프레임) | `30ms` | `1000ms` (기본) | `500ms` | `true` |

- **코맥스**: 8바이트 프레임은 9ms 남짓이고, 월패드는 폴링을 묶음(burst)으로 보내며 묶음 사이에 수십 ms 이상의 휴지 구간이 있습니다(EW11 경유 측정 예: TCP 청크 간격 p10 약 87ms). `30ms`는 프레임 하나보다 충분히 길면서 휴지 구간 안에 전송이 끝나도록 잡은 값입니다. 난방처럼 응답이 느린 장치가 많다면 해당 엔티티에만 `tx_min_interval`을 더 길게 주세요.
- **NASA**: 프레임이 수십 바이트(수십 ms)로 길고 실내기/실외기가 주기적으로 통신하지만, 버스가 비어 있는 시간이 훨씬 깁니다(측정 예: 청크 간격 p10 약 0.77초). 실내기가 명령 묶음을 처리할 시간을 주기 위해 `tx_min_interval`을 조금 더 길게 둡니다.
- 디버그 로그에는 큐가 비워질 때마다 요약(`TX queue drained: ... jobs, ... coalesced, max depth ..., idle wait ...ms`)이 출력되므로 값을 조정할 때 참고하세요.

```yaml
homenet_bridge:
  packet_defaults:
    tx_delay: 50ms
    tx_timeout: 500ms
    tx_retry_cnt: 3
    tx_retry_backoff: 2   # 선택: 50ms → 100ms → 200ms
    tx_idle_gap: 30ms
    tx_min_interval: 300ms
    tx_coalesce: true
```

## 지원하는 체크섬 알고리즘 (Supported Checksum Algorithms)

패킷 무결성 검증을 위한 체크섬 알고리즘을 문자열로 지정할 수 있습니다. 아래 목록에 없는 복잡한 로직은 CEL 표현식으로 직접 구현해야 합니다.

### 1바이트 체크섬 (`rx_checksum` / `tx_checksum`)

> 규칙: `crc8*`는 **헤더+데이터 포함**, `crc8*_no_header`는 **헤더 제외(데이터만)** 입니다.

| 알고리즘 (값) | 범위 | 계산 로직 (Pseudo-code) |
| :--- | :--- | :--- |
| `add` | 헤더 + 데이터 | `Sum(All Bytes) & 0xFF` |
| `add_no_header` | 데이터 | `Sum(Data Bytes) & 0xFF` |
| `xor` | 헤더 + 데이터 | `XOR(All Bytes)` |
| `xor_no_header` | 데이터 | `XOR(Data Bytes)` |
| `add_final_xor(0xNN)` | 헤더 + 데이터 | `(Sum(All Bytes) & 0xFF) ^ 0xNN` (LGAP 등) |
| `add_final_xor_no_header(0xNN)` | 데이터 | `(Sum(Data Bytes) & 0xFF) ^ 0xNN` |
| `add_final_add(0xNN)` | 헤더 + 데이터 | `(Sum(All Bytes) + 0xNN) & 0xFF` |
| `add_final_add_no_header(0xNN)` | 데이터 | `(Sum(Data Bytes) + 0xNN) & 0xFF` |
| `xor_final_xor(0xNN)` / `xor_final(0xNN)` | 헤더 + 데이터 | `XOR(All Bytes) ^ 0xNN` |
| `xor_final_xor_no_header(0xNN)` / `xor_final_no_header(0xNN)` | 데이터 | `XOR(Data Bytes) ^ 0xNN` |
| `xor_final_add(0xNN)` | 헤더 + 데이터 | `(XOR(All Bytes) + 0xNN) & 0xFF` |
| `xor_final_add_no_header(0xNN)` | 데이터 | `(XOR(Data Bytes) + 0xNN) & 0xFF` |
| `samsung_rx` (Deprecated) | 데이터 | 초기값 `0xB0`.<br>1. `crc = 0xB0 ^ XOR(Data)`<br>2. 만약 `data[0] < 0x7C`이면, `crc ^= 0x80` |
| `samsung_tx` (Deprecated) | 데이터 | 초기값 `0x00`.<br>`crc = 0x00 ^ XOR(Data) ^ 0x80` (`xor_final_xor_no_header(0x80)`와 동일) |
| `samsung_xor` | 패킷 전체 | 모든 바이트를 XOR한 후 최상위 비트를 0으로 설정 (`crc & 0x7F`) |
| `bestin_sum` | 헤더 + 데이터 | 초기값 `3`.<br>각 바이트 `b`에 대해: `sum = ((b ^ sum) + 1) & 0xFF` |
| `crc8` / `crc8_no_header` | 헤더+데이터 / 데이터 | CRC-8 (`poly=0x07`, `init=0x00`, `refin=false`, `refout=false`, `xorOut=0x00`) |
| `crc8_maxim` / `crc8_maxim_no_header` | 헤더+데이터 / 데이터 | CRC-8/MAXIM (`poly=0x31`, `init=0x00`, `refin=true`, `refout=true`, `xorOut=0x00`) |
| `crc8_rohc` / `crc8_rohc_no_header` | 헤더+데이터 / 데이터 | CRC-8/ROHC (`poly=0x07`, `init=0xFF`, `refin=true`, `refout=true`, `xorOut=0x00`) |
| `crc8_wcdma` / `crc8_wcdma_no_header` | 헤더+데이터 / 데이터 | CRC-8/WCDMA (`poly=0x9B`, `init=0x00`, `refin=true`, `refout=true`, `xorOut=0x00`) |
| `none` | - | 체크섬 검사를 하지 않음 |

### 2바이트 체크섬 (`rx_checksum2` / `tx_checksum2`)

> 규칙: `crc16_*`는 **헤더+데이터 포함**, `crc16_*_no_header`는 **헤더 제외(데이터만)** 입니다.

| 알고리즘 (값) | 범위 | 계산 로직 (Pseudo-code) |
| :--- | :--- | :--- |
| `xor_add` | 헤더 + 데이터 | 1. `xor_sum = XOR(All Bytes)`<br>2. `add_sum = Sum(All Bytes)`<br>3. `final_add = (add_sum + xor_sum) & 0xFF`<br>결과: `[xor_sum, final_add]` (2바이트 배열) |
| `crc_ccitt_xmodem` | 데이터 (헤더 제외) | 레거시 별칭(alias). `crc16_xmodem_no_header`와 동일 |
| `crc16_xmodem` / `crc16_xmodem_no_header` | 헤더+데이터 / 데이터 | CRC-16/XMODEM (`poly=0x1021`, `init=0x0000`, `refin=false`, `refout=false`, `xorOut=0x0000`) |
| `crc16_ccitt_false` / `crc16_ccitt_false_no_header` | 헤더+데이터 / 데이터 | CRC-16/CCITT-FALSE (`poly=0x1021`, `init=0xFFFF`, `refin=false`, `refout=false`, `xorOut=0x0000`) |
| `crc16_modbus` / `crc16_modbus_no_header` | 헤더+데이터 / 데이터 | CRC-16/MODBUS (`poly=0x8005`, `init=0xFFFF`, `refin=true`, `refout=true`, `xorOut=0x0000`) |
| `crc16_ibm` / `crc16_ibm_no_header` | 헤더+데이터 / 데이터 | CRC-16/IBM (`poly=0x8005`, `init=0x0000`, `refin=true`, `refout=true`, `xorOut=0x0000`) |
| `crc16_kermit` / `crc16_kermit_no_header` | 헤더+데이터 / 데이터 | CRC-16/KERMIT (`poly=0x1021`, `init=0x0000`, `refin=true`, `refout=true`, `xorOut=0x0000`) |
| `crc16_x25` / `crc16_x25_no_header` | 헤더+데이터 / 데이터 | CRC-16/X25 (`poly=0x1021`, `init=0xFFFF`, `refin=true`, `refout=true`, `xorOut=0xFFFF`) |

> **참고**: 체크섬 필드에 알고리즘 이름 대신 CEL 표현식을 작성하면 커스텀 로직을 적용할 수 있습니다.
> 예: `rx_checksum: "data[0] + data[1]"`
>
> **사용 가능한 컨텍스트 변수**:
> * `data`: 패킷 데이터 (List of int, 헤더 포함)
> * `len`: 패킷 데이터 전체 길이 (int)
> * `header_len`: 수신된 패킷의 헤더 길이 (int)
> * 커스텀 파라미터 함수(`crc8`, `crc16` 등) 및 상세 내용은 [CEL 가이드](./cel-guide.md#6-체크섬-계산-rx_checksum-tx_checksum)를 참고하세요.

### 체크섬 문제 해결 (Troubleshooting)

체크섬 검증이 실패하여 패킷이 수신되지 않는 경우 다음 단계를 확인하세요.

1.  **로그 확인**: 로그 레벨을 `debug`로 설정하고 `Raw Packet` 로그를 확인하여 수신되는 패킷의 실제 바이트 값을 캡처합니다.
2.  **알고리즘 검증**: 위 표의 로직을 사용하여 수동으로 체크섬을 계산해 봅니다.

> [!TIP]
> 체크섬 계산 결과로 리스트(예: 2바이트 체크섬)를 반환하는 경우, 리스트 내 모든 요소의 타입이 일치해야 합니다. 동적 값(`dyn`)이 포함된다면 `int()`로 캐스팅하세요. (참고: [CEL 가이드](./cel-guide.md#자주-발생하는-문제와-팁-troubleshooting))

## 기본 예제 (양방향 동일 헤더/푸터)
`kocom.homenet_bridge.yaml`은 동일한 헤더·푸터와 단순 합산 체크섬을 사용합니다.

```yaml
homenet_bridge:
  packet_defaults:
    rx_timeout: 10ms
    tx_delay: 50ms
    tx_timeout: 500ms
    tx_retry_cnt: 3
    rx_header: [0xAA, 0x55]
    rx_footer: [0x0D, 0x0D]
    tx_header: [0xAA, 0x55]
    tx_footer: [0x0D, 0x0D]
    rx_checksum: add_no_header
    tx_checksum: add_no_header
```

## 이중 체크섬 예제
`ezville.homenet_bridge.yaml`은 XOR+합산 방식의 보조 체크섬을 사용합니다. 기본 체크섬이 없을 때 `rx_checksum`를 생략하고 `rx_checksum2`만 둘 수도 있습니다.

```yaml
homenet_bridge:
  packet_defaults:
    rx_header: [0xF7]
    tx_header: [0xF7]
    rx_checksum2: xor_add
    tx_checksum2: xor_add
```

## 브랜드별 커스텀 계산기 예제
`samsung_sds.homenet_bridge.yaml`은 전용 체크섬 함수와 유효 헤더 검증을 사용합니다. `rx_valid_headers`는 체크섬 충돌로 인한 잘못된 패킷 인식을 방지합니다.

```yaml
homenet_bridge:
  packet_defaults:
    rx_checksum: samsung_xor
    tx_checksum: samsung_xor
    rx_valid_headers: [0xB0, 0xAD, 0xCC, 0xA4]
```

## 동적 패킷 길이 계산 (`rx_length_expr`)

패킷 내 특정 바이트가 길이를 나타내지만, 모든 패킷에 적용되지 않는 경우 CEL 표현식을 사용합니다.

> [!NOTE]
> `rx_length_expr`은 `rx_length`나 `rx_footer`가 없을 때(Strategy C: Checksum Sweep)만 적용됩니다.
> `rx_length`가 함께 정의되면 무시되며 경고 로그가 출력됩니다.

### 사용 예시: Bestin

Bestin 패킷 구조:
- `data[0]`: 헤더 (0x02)
- `data[1]`: 디바이스 ID
- `data[2]`: 패킷 길이 (일부 디바이스에서만 유효)

```yaml
homenet_bridge:
  packet_defaults:
    rx_header: [0x02]
    rx_checksum: bestin_sum

    # offset 1이 0x28(난방) 또는 0x2E(가스밸브)일 때만 offset 2가 길이
    # 조명(0x3x), 환기팬(0x61) 등은 0 반환 → Checksum Sweep fallback
    rx_length_expr: "data[1] == 0x28 || data[1] == 0x2E ? data[2] : 0"
```

### CEL 표현식 규칙

**사용 가능한 컨텍스트 변수:**
*   `data`: 현재 수신 버퍼 데이터 (List of int).
*   `len`: 현재 수신 버퍼의 남은 길이 (int).

| 반환값 | 동작 |
|--------|------|
| `> 0` | 해당 길이로 체크섬 검증 후 패킷 추출 |
| `0` 또는 음수 | Checksum Sweep fallback (모든 길이 순회) |
| 버퍼 길이 초과 | 더 많은 데이터 대기 |

## 작성 팁
1. 헤더/푸터와 체크섬 계산 규칙을 모르면 우선 패킷 캡처를 진행한 뒤, 동일한 구간을 `state.data`로 맞춰 넣으세요.
2. 엔티티마다 특이 규칙이 있을 경우 해당 엔티티 블록 안에 `packet_defaults`를 중첩해 일부 값만 덮어쓰면 됩니다. (`tx_timeout`, `tx_retry_cnt`, `tx_delay`, `tx_retry_backoff`, `tx_min_interval`, `tx_coalesce`, `tx_idle_gap`, `tx_idle_max_wait`는 엔티티별로 덮어쓸 수 있습니다.)
3. 타임아웃과 지연은 장비 응답 속도에 맞춰 조정하되, 과도하게 짧으면 재전송이 반복되고 길면 UI 반응이 느려집니다.
