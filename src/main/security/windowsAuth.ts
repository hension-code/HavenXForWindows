import { Worker } from 'worker_threads'
import type { WindowsAuthResult } from '@shared/types'

export interface WindowsAuthPromptOptions {
  hwndBuffer?: Buffer | null
  caption: string
  message: string
}

/**
 * 将 Electron BrowserWindow.getNativeWindowHandle() 的 Buffer 转为 BigInt HWND
 */
export function nativeHandleToBigInt(handle?: Buffer | null): bigint {
  if (!handle || handle.length < 4) return 0n
  return handle.length >= 8 ? handle.readBigUInt64LE(0) : BigInt(handle.readUInt32LE(0))
}

/**
 * 将 WinRT UserConsentVerificationResult 枚举映射为统一的验证结果
 * 0: Verified, 1: DeviceNotPresent, 2: NotConfiguredForUser,
 * 3: DisabledByPolicy, 4: DeviceBusy, 5: RetriesExhausted, 6: Canceled
 */
export function mapUserConsentVerificationResult(
  code: number
): WindowsAuthResult | 'fallback' {
  switch (code) {
    case 0:
      return { status: 'verified', method: 'windows_hello' }
    case 6:
      return { status: 'canceled', method: 'windows_hello' }
    case 4:
      return { status: 'failed', method: 'windows_hello', message: 'Biometric device is busy' }
    case 5:
      return { status: 'failed', method: 'windows_hello', message: 'Verification retries exhausted' }
    case 1:
    case 2:
    case 3:
    default:
      return 'fallback'
  }
}

/**
 * 在独立 Worker 线程内执行 Windows 原生身份验证（不阻塞 Electron 主线程）：
 * 1. 优先调用 WinRT UserConsentVerifier（支持 Windows Hello 人脸 / 指纹 / PIN / 安全密钥 / 密码切换）
 * 2. 若未配置 Windows Hello 或不可用，自动回退 Win32 CredUIPromptForWindowsCredentialsW + LsaLogonUser / LogonUserW
 */
const WINDOWS_AUTH_WORKER_SOURCE = `
'use strict';
const { parentPort, workerData } = require('worker_threads');
const koffi = require(workerData.koffiPath);

const hwndBigInt = BigInt(workerData.hwnd || 0);
const captionText = String(workerData.caption || 'HavenX');
const messageText = String(workerData.message || 'Verify your identity to continue');
const ptrSize = koffi.sizeof('uintptr_t');

const GUID = koffi.struct('GUID', {
  Data1: 'uint32_t',
  Data2: 'uint16_t',
  Data3: 'uint16_t',
  Data4: koffi.array('uint8_t', 8)
});

function parseGuid(str) {
  const parts = str.replace(/[{}]/g, '').split('-');
  const d4Hex = parts[3] + parts[4];
  const d4 = [];
  for (let i = 0; i < 8; i++) {
    d4.push(parseInt(d4Hex.slice(i * 2, i * 2 + 2), 16));
  }
  return {
    Data1: parseInt(parts[0], 16) >>> 0,
    Data2: parseInt(parts[1], 16),
    Data3: parseInt(parts[2], 16),
    Data4: d4
  };
}

function tryWindowsHello() {
  let combase, kernel32;
  try {
    combase = koffi.load('combase.dll');
    kernel32 = koffi.load('kernel32.dll');
  } catch (err) {
    return { fallback: true, error: String(err) };
  }

  const RoInitialize = combase.func('int32_t __stdcall RoInitialize(int32_t initType)');
  const RoUninitialize = combase.func('void __stdcall RoUninitialize()');
  const WindowsCreateString = combase.func(
    'int32_t __stdcall WindowsCreateString(const char16_t* sourceString, uint32_t length, _Out_ uintptr_t* str)'
  );
  const WindowsDeleteString = combase.func('int32_t __stdcall WindowsDeleteString(uintptr_t str)');
  const RoGetActivationFactory = combase.func(
    'int32_t __stdcall RoGetActivationFactory(uintptr_t activatableClassId, const GUID* iid, _Out_ uintptr_t* factory)'
  );
  const Sleep = kernel32.func('void __stdcall Sleep(uint32_t dwMilliseconds)');

  const QueryInterfaceProto = koffi.proto(
    'int32_t __stdcall QueryInterfaceProto(uintptr_t self, const GUID* riid, _Out_ uintptr_t* ppv)'
  );
  const ReleaseProto = koffi.proto('uint32_t __stdcall ReleaseProto(uintptr_t self)');
  const CheckAvailProto = koffi.proto(
    'int32_t __stdcall CheckAvailProto(uintptr_t self, _Out_ uintptr_t* op)'
  );
  const ReqVerifyProto = koffi.proto(
    'int32_t __stdcall ReqVerifyProto(uintptr_t self, uintptr_t message, _Out_ uintptr_t* op)'
  );
  const ReqVerifyForWindowProto = koffi.proto(
    'int32_t __stdcall ReqVerifyForWindowProto(uintptr_t self, uintptr_t hwnd, uintptr_t message, const GUID* riid, _Out_ uintptr_t* op)'
  );
  const GetStatusProto = koffi.proto(
    'int32_t __stdcall GetStatusProto(uintptr_t self, _Out_ int32_t* status)'
  );
  const GetResultsProto = koffi.proto(
    'int32_t __stdcall GetResultsProto(uintptr_t self, _Out_ int32_t* result)'
  );

  function callVtable(objPtr, index, proto, ...args) {
    const vtable = koffi.decode(objPtr, 'uintptr_t');
    const slotAddr =
      typeof vtable === 'bigint' ? vtable + BigInt(index * ptrSize) : vtable + index * ptrSize;
    const fnPtr = koffi.decode(slotAddr, 'uintptr_t');
    return koffi.call(fnPtr, proto, objPtr, ...args);
  }

  function releaseSafe(ptr) {
    if (ptr && ptr !== 0 && ptr !== 0n) {
      try {
        callVtable(ptr, 2, ReleaseProto);
      } catch {
        // ignore
      }
    }
  }

  function awaitAsyncInt32(opPtr, iidAsyncInfo, maxWaitMs) {
    const asyncInfoOut = [0];
    const hrQi = callVtable(opPtr, 0, QueryInterfaceProto, iidAsyncInfo, asyncInfoOut);
    if (hrQi !== 0 || !asyncInfoOut[0]) {
      return { ok: false, hr: hrQi };
    }
    try {
      const statusOut = [0];
      const deadline = Date.now() + maxWaitMs;
      while (Date.now() < deadline) {
        const hrSt = callVtable(asyncInfoOut[0], 7, GetStatusProto, statusOut);
        if (hrSt !== 0) return { ok: false, hr: hrSt };
        if (statusOut[0] !== 0) break;
        Sleep(20);
      }
      if (statusOut[0] === 2) {
        return { ok: true, canceled: true, value: 6 };
      }
      if (statusOut[0] !== 1) {
        return { ok: false, status: statusOut[0] };
      }
      const resOut = [-1];
      const hrRes = callVtable(opPtr, 8, GetResultsProto, resOut);
      if (hrRes !== 0) return { ok: false, hr: hrRes };
      return { ok: true, value: resOut[0] };
    } finally {
      releaseSafe(asyncInfoOut[0]);
    }
  }

  const IID_Statics = parseGuid('AF4F3F91-564C-4DDC-B8B5-973447627C65');
  const IID_Interop = parseGuid('39E050C3-4E74-441A-8DC0-B81104DF949C');
  const IID_AsyncInfo = parseGuid('00000036-0000-0000-C000-000000000046');
  const IID_AsyncOpResult = parseGuid('FD596FFD-2318-558F-9DBE-D21DF43764A5');

  const hrInit = RoInitialize(1); // RO_INIT_MULTITHREADED
  const shouldUninit = hrInit === 0 || hrInit === 1;
  const className = 'Windows.Security.Credentials.UI.UserConsentVerifier';
  const hClassOut = [0];
  const hMsgOut = [0];
  let staticsPtr = 0;
  let interopPtr = 0;
  let availOpPtr = 0;
  let verifyOpPtr = 0;

  try {
    if (WindowsCreateString(className, className.length, hClassOut) !== 0 || !hClassOut[0]) {
      return { fallback: true };
    }

    const factoryOut = [0];
    if (RoGetActivationFactory(hClassOut[0], IID_Statics, factoryOut) !== 0 || !factoryOut[0]) {
      return { fallback: true };
    }
    staticsPtr = factoryOut[0];

    const availOut = [0];
    if (callVtable(staticsPtr, 6, CheckAvailProto, availOut) !== 0 || !availOut[0]) {
      return { fallback: true };
    }
    availOpPtr = availOut[0];

    const availRes = awaitAsyncInt32(availOpPtr, IID_AsyncInfo, 10000);
    // 0 === UserConsentVerifierAvailability.Available
    if (!availRes.ok || availRes.value !== 0) {
      return { fallback: true, availability: availRes.value };
    }

    if (WindowsCreateString(messageText, messageText.length, hMsgOut) !== 0 || !hMsgOut[0]) {
      return { fallback: true };
    }

    const verifyOut = [0];
    let hrReq = -1;
    if (hwndBigInt !== 0n) {
      const interopOut = [0];
      const hrInterop = RoGetActivationFactory(hClassOut[0], IID_Interop, interopOut);
      if (hrInterop === 0 && interopOut[0]) {
        interopPtr = interopOut[0];
        hrReq = callVtable(
          interopPtr,
          6,
          ReqVerifyForWindowProto,
          hwndBigInt,
          hMsgOut[0],
          IID_AsyncOpResult,
          verifyOut
        );
      }
    }

    if (hrReq !== 0 || !verifyOut[0]) {
      hrReq = callVtable(staticsPtr, 7, ReqVerifyProto, hMsgOut[0], verifyOut);
    }

    if (hrReq !== 0 || !verifyOut[0]) {
      return { fallback: true };
    }
    verifyOpPtr = verifyOut[0];

    // 等待用户完成生物识别或 PIN 验证（最长 5 分钟）
    const verifyRes = awaitAsyncInt32(verifyOpPtr, IID_AsyncInfo, 300000);
    if (!verifyRes.ok) {
      return { fallback: true };
    }
    return { fallback: false, code: verifyRes.value };
  } catch (err) {
    return { fallback: true, error: String(err) };
  } finally {
    releaseSafe(verifyOpPtr);
    releaseSafe(availOpPtr);
    releaseSafe(interopPtr);
    releaseSafe(staticsPtr);
    if (hMsgOut[0]) WindowsDeleteString(hMsgOut[0]);
    if (hClassOut[0]) WindowsDeleteString(hClassOut[0]);
    if (shouldUninit) RoUninitialize();
  }
}

function tryCredUiFallback() {
  let credui, ole32, secur32, advapi32, kernel32;
  try {
    credui = koffi.load('credui.dll');
    ole32 = koffi.load('ole32.dll');
    secur32 = koffi.load('secur32.dll');
    advapi32 = koffi.load('advapi32.dll');
    kernel32 = koffi.load('kernel32.dll');
  } catch (err) {
    return { status: 'unavailable', message: String(err) };
  }

  const CREDUI_INFOW = koffi.struct('CREDUI_INFOW', {
    cbSize: 'uint32_t',
    hwndParent: 'uintptr_t',
    pszMessageText: 'const char16_t*',
    pszCaptionText: 'const char16_t*',
    hbmBanner: 'uintptr_t'
  });

  const LSA_STRING = koffi.struct('LSA_STRING', {
    Length: 'uint16_t',
    MaximumLength: 'uint16_t',
    Buffer: 'const char*'
  });

  const LUID = koffi.struct('LUID', {
    LowPart: 'uint32_t',
    HighPart: 'int32_t'
  });

  const TOKEN_SOURCE = koffi.struct('TOKEN_SOURCE', {
    SourceName: koffi.array('uint8_t', 8),
    SourceIdentifier: LUID
  });

  const CredUIPromptForWindowsCredentialsW = credui.func(
    'uint32_t __stdcall CredUIPromptForWindowsCredentialsW(const CREDUI_INFOW* pUiInfo, uint32_t dwAuthError, _Inout_ uint32_t* pulAuthPackage, uintptr_t pvInAuthBuffer, uint32_t ulInAuthBufferSize, _Out_ uintptr_t* ppvOutAuthBuffer, _Out_ uint32_t* pulOutAuthBufferSize, _Inout_ int* pfSave, uint32_t dwFlags)'
  );
  const CredUnPackAuthenticationBufferW = credui.func(
    'int __stdcall CredUnPackAuthenticationBufferW(uint32_t dwFlags, uintptr_t pAuthBuffer, uint32_t cbAuthBuffer, _Out_ uint16_t* pszUserName, _Inout_ uint32_t* pcchMaxUserName, _Out_ uint16_t* pszDomainName, _Inout_ uint32_t* pcchMaxDomainName, _Out_ uint16_t* pszPassword, _Inout_ uint32_t* pcchMaxPassword)'
  );
  const CoTaskMemFree = ole32.func('void __stdcall CoTaskMemFree(uintptr_t pv)');
  const LsaConnectUntrusted = secur32.func('int32_t __stdcall LsaConnectUntrusted(_Out_ uintptr_t* LsaHandle)');
  const LsaDeregisterLogonProcess = secur32.func('int32_t __stdcall LsaDeregisterLogonProcess(uintptr_t LsaHandle)');
  const LsaFreeReturnBuffer = secur32.func('int32_t __stdcall LsaFreeReturnBuffer(uintptr_t Buffer)');
  const LsaLogonUser = secur32.func(
    'int32_t __stdcall LsaLogonUser(uintptr_t LsaHandle, const LSA_STRING* OriginName, int32_t LogonType, uint32_t AuthenticationPackage, uintptr_t AuthenticationInformation, uint32_t AuthenticationInformationLength, uintptr_t LocalGroups, const TOKEN_SOURCE* SourceContext, _Out_ uintptr_t* ProfileBuffer, _Out_ uint32_t* ProfileBufferLength, _Out_ LUID* LogonId, _Out_ uintptr_t* Token, _Out_ uint8_t* Quotas, _Out_ int32_t* SubStatus)'
  );
  const GetCurrentProcess = kernel32.func('uintptr_t __stdcall GetCurrentProcess()');
  const CloseHandle = kernel32.func('int __stdcall CloseHandle(uintptr_t hObject)');
  const GetLastError = kernel32.func('uint32_t __stdcall GetLastError()');
  const OpenProcessToken = advapi32.func(
    'int __stdcall OpenProcessToken(uintptr_t ProcessHandle, uint32_t DesiredAccess, _Out_ uintptr_t* TokenHandle)'
  );
  const GetTokenInformation = advapi32.func(
    'int __stdcall GetTokenInformation(uintptr_t TokenHandle, int32_t TokenInformationClass, _Out_ uint8_t* TokenInformation, uint32_t TokenInformationLength, _Out_ uint32_t* ReturnLength)'
  );
  const EqualSid = advapi32.func('int __stdcall EqualSid(uintptr_t pSid1, uintptr_t pSid2)');
  const LogonUserW = advapi32.func(
    'int __stdcall LogonUserW(const char16_t* lpszUsername, const char16_t* lpszDomain, const char16_t* lpszPassword, uint32_t dwLogonType, uint32_t dwLogonProvider, _Out_ uintptr_t* phToken)'
  );

  function readTokenUserInfo(tokenHandle) {
    const buf = Buffer.alloc(256);
    const retLen = [0];
    const ok = GetTokenInformation(tokenHandle, 1, buf, buf.length, retLen);
    if (!ok) return null;
    // TOKEN_USER 首字段为 PSID 指针
    const sidPtr = ptrSize === 8 ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0));
    return { buf, sidPtr };
  }

  function isSameCurrentUser(candidateToken) {
    const curTokenOut = [0];
    if (!OpenProcessToken(GetCurrentProcess(), 0x0008, curTokenOut) || !curTokenOut[0]) {
      return false;
    }
    try {
      const curInfo = readTokenUserInfo(curTokenOut[0]);
      const candInfo = readTokenUserInfo(candidateToken);
      if (!curInfo || !candInfo) return false;
      return EqualSid(curInfo.sidPtr, candInfo.sidPtr) !== 0;
    } finally {
      CloseHandle(curTokenOut[0]);
    }
  }

  function verifyViaLsa(authPackage, authBufPtr, authBufSize) {
    const lsaHandleOut = [0];
    if (LsaConnectUntrusted(lsaHandleOut) !== 0 || !lsaHandleOut[0]) {
      return { attempted: false, verified: false };
    }
    try {
      const origin = 'HavenX';
      const originStr = { Length: origin.length, MaximumLength: origin.length + 1, Buffer: origin };
      const sourceCtx = {
        SourceName: [0x48, 0x61, 0x76, 0x65, 0x6e, 0x58, 0x00, 0x00],
        SourceIdentifier: { LowPart: 1, HighPart: 0 }
      };
      // 先尝试 Unlock (7)，再尝试 Interactive (2) 与 Network (3)
      for (const logonType of [7, 2, 3]) {
        const profileOut = [0];
        const profileLenOut = [0];
        const logonIdOut = [{ LowPart: 0, HighPart: 0 }];
        const tokenOut = [0];
        const quotasBuf = Buffer.alloc(64);
        const subStatusOut = [0];
        const ntStatus = LsaLogonUser(
          lsaHandleOut[0],
          originStr,
          logonType,
          authPackage,
          authBufPtr,
          authBufSize,
          0,
          sourceCtx,
          profileOut,
          profileLenOut,
          logonIdOut,
          tokenOut,
          quotasBuf,
          subStatusOut
        );
        if (profileOut[0]) {
          LsaFreeReturnBuffer(profileOut[0]);
        }
        if (ntStatus === 0 && tokenOut[0]) {
          try {
            if (isSameCurrentUser(tokenOut[0])) {
              return { attempted: true, verified: true };
            }
            return { attempted: true, verified: false, wrongUser: true };
          } finally {
            CloseHandle(tokenOut[0]);
          }
        }
        // STATUS_LOGON_FAILURE (0xC000006D) / STATUS_WRONG_PASSWORD (0xC000006A)
        const uStatus = ntStatus >>> 0;
        if (uStatus === 0xc000006d || uStatus === 0xc000006a) {
          return { attempted: true, verified: false };
        }
      }
      return { attempted: false, verified: false };
    } finally {
      LsaDeregisterLogonProcess(lsaHandleOut[0]);
    }
  }

  function decodeUtf16Z(u16Arr) {
    let end = u16Arr.indexOf(0);
    if (end < 0) end = u16Arr.length;
    return String.fromCharCode(...u16Arr.subarray(0, end));
  }

  function verifyViaLogonUser(authBufPtr, authBufSize) {
    const userBuf = new Uint16Array(512);
    const domainBuf = new Uint16Array(512);
    const pwdBuf = new Uint16Array(512);
    const userLen = [userBuf.length];
    const domainLen = [domainBuf.length];
    const pwdLen = [pwdBuf.length];

    try {
      const unpacked = CredUnPackAuthenticationBufferW(
        0,
        authBufPtr,
        authBufSize,
        userBuf,
        userLen,
        domainBuf,
        domainLen,
        pwdBuf,
        pwdLen
      );
      if (!unpacked) return { verified: false, restriction: false };

      let user = decodeUtf16Z(userBuf);
      let domain = decodeUtf16Z(domainBuf);
      const pwd = decodeUtf16Z(pwdBuf);

      if (!domain && user.includes('\\\\')) {
        const idx = user.indexOf('\\\\');
        domain = user.slice(0, idx);
        user = user.slice(idx + 1);
      }

      const tokenOut = [0];
      const ok = LogonUserW(user, domain || null, pwd, 2, 0, tokenOut);
      if (ok && tokenOut[0]) {
        try {
          return { verified: isSameCurrentUser(tokenOut[0]), restriction: false };
        } finally {
          CloseHandle(tokenOut[0]);
        }
      }
      const errCode = GetLastError();
      // ERROR_ACCOUNT_RESTRICTION = 1327 (常见于空密码账户限制)
      return { verified: false, restriction: errCode === 1327 };
    } finally {
      pwdBuf.fill(0);
    }
  }

  const CREDUIWIN_ENUMERATE_CURRENT_USER = 0x00000200;
  const ERROR_SUCCESS = 0;
  const ERROR_CANCELLED = 1223;
  const ERROR_LOGON_FAILURE = 1326;

  const uiInfo = {
    cbSize: koffi.sizeof(CREDUI_INFOW),
    hwndParent: hwndBigInt,
    pszMessageText: messageText,
    pszCaptionText: captionText,
    hbmBanner: 0
  };

  let dwAuthError = 0;
  const authPackageOut = [0];
  const saveOut = [0];

  for (let attempt = 0; attempt < 5; attempt++) {
    const outBufPtr = [0];
    const outBufSize = [0];
    authPackageOut[0] = 0;

    const ret = CredUIPromptForWindowsCredentialsW(
      uiInfo,
      dwAuthError,
      authPackageOut,
      0,
      0,
      outBufPtr,
      outBufSize,
      saveOut,
      CREDUIWIN_ENUMERATE_CURRENT_USER
    );

    if (ret === ERROR_CANCELLED) {
      return { status: 'canceled', method: 'credui' };
    }
    if (ret !== ERROR_SUCCESS || !outBufPtr[0] || !outBufSize[0]) {
      return { status: 'unavailable', method: 'credui', message: 'CredUI returned ' + ret };
    }

    try {
      const lsaRes = verifyViaLsa(authPackageOut[0], outBufPtr[0], outBufSize[0]);
      if (lsaRes.verified) {
        return { status: 'verified', method: 'credui' };
      }

      if (!lsaRes.attempted) {
        const logonRes = verifyViaLogonUser(outBufPtr[0], outBufSize[0]);
        if (logonRes.verified) {
          return { status: 'verified', method: 'credui' };
        }
        if (logonRes.restriction) {
          return {
            status: 'unavailable',
            method: 'credui',
            message: 'Account restriction (empty Windows password is not permitted)'
          };
        }
      }

      dwAuthError = ERROR_LOGON_FAILURE;
    } finally {
      try {
        const zeroView = koffi.view(outBufPtr[0], outBufSize[0]);
        new Uint8Array(zeroView).fill(0);
      } catch {
        // ignore
      }
      CoTaskMemFree(outBufPtr[0]);
    }
  }

  return { status: 'failed', method: 'credui', message: 'Too many failed attempts' };
}

try {
  const helloRes = tryWindowsHello();
  const shouldFallback =
    helloRes.fallback ||
    helloRes.code === 1 ||
    helloRes.code === 2 ||
    helloRes.code === 3;
  if (!shouldFallback) {
    parentPort.postMessage({ kind: 'hello', code: helloRes.code });
  } else {
    const credRes = tryCredUiFallback();
    parentPort.postMessage({ kind: 'result', result: credRes });
  }
} catch (err) {
  parentPort.postMessage({
    kind: 'result',
    result: { status: 'unavailable', message: String(err) }
  });
}
`

export function verifyWindowsUserIdentity(
  options: WindowsAuthPromptOptions
): Promise<WindowsAuthResult> {
  if (process.platform !== 'win32') {
    return Promise.resolve({
      status: 'unavailable',
      message: 'Windows authentication is only supported on Windows'
    })
  }

  return new Promise<WindowsAuthResult>((resolve) => {
    let settled = false
    const finish = (result: WindowsAuthResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }

    try {
      const koffiPath = require.resolve('koffi')
      const hwnd = nativeHandleToBigInt(options.hwndBuffer).toString()
      const worker = new Worker(WINDOWS_AUTH_WORKER_SOURCE, {
        eval: true,
        workerData: {
          koffiPath,
          hwnd,
          caption: options.caption,
          message: options.message
        }
      })

      worker.on('message', (msg: { kind: 'hello'; code: number } | { kind: 'result'; result: WindowsAuthResult }) => {
        if (msg.kind === 'hello') {
          const mapped = mapUserConsentVerificationResult(msg.code)
          if (mapped === 'fallback') {
            finish({
              status: 'unavailable',
              method: 'windows_hello',
              message: `Windows Hello unavailable (${msg.code})`
            })
          } else {
            finish(mapped)
          }
          return
        }
        finish(msg.result)
      })

      worker.on('error', (err) => {
        finish({ status: 'unavailable', message: err.message })
      })

      worker.on('exit', (code) => {
        if (!settled) {
          finish({
            status: 'unavailable',
            message: `Windows auth worker exited unexpectedly (${code})`
          })
        }
      })
    } catch (err) {
      finish({
        status: 'unavailable',
        message: err instanceof Error ? err.message : String(err)
      })
    }
  })
}
