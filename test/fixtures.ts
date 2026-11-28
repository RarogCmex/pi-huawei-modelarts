/**
 * Recorded gateway bodies, byte-copied from the probe ledgers — never typed by
 * hand (a synthetic fixture standing in for a recorded one is how false claims
 * ship). Source: research/providers/huawei-modelarts/raw/probe-log.jsonl and
 * raw/build-ledger.json (2026-11-26/27); the probe id that produced each body
 * is named beside it.
 *
 * pi-ai's OpenAI SDK flattens these into `errorMessage` as
 * `<status>: {<serialized error object>}` — the wire tests and error tests drive
 * the real adapter against these bodies where that matters, and the pure
 * rewrites are asserted on the flattened strings pi composes (see errors.test.ts).
 */

/** HK bad-key body — probe A_hk_openai_k2 (401). */
export const BODY_81003_HK = {
  error: {
    code: "ModelArts.81003",
    message:
      "Failed to parse the authentication information in the request header. See the MaaS API Reference and provide valid authentication information in the request header.",
    param: null,
    type: "Unauthorized",
  },
  error_code: "ModelArts.81003",
  error_msg:
    "Failed to parse the authentication information in the request header. See the MaaS API Reference and provide valid authentication information in the request header.",
};

/** CN bad-key body — probe A_cn_openai_k1/k2 (401); dialect differs per host. */
export const BODY_81003_CN = {
  error: {
    code: "ModelArts.81003",
    message: "Invalid authorization header.",
    param: null,
    type: "Unauthorized",
  },
  error_code: "ModelArts.81003",
  error_msg: "Invalid authorization header.",
};

/** CN no-Bearer body — probe B3 (400, type BadRequest). */
export const BODY_81002_CN = {
  error: {
    code: "ModelArts.81002",
    message:
      "Failed to retrieve the request header. The Authorization header is empty or does not start with Bearer. See the MaaS API Reference and provide valid authentication information in the request header.",
    param: null,
    type: "BadRequest",
  },
  error_code: "ModelArts.81002",
  error_msg:
    "Failed to retrieve the request header. The Authorization header is empty or does not start with Bearer.",
};

/** 403 no-access body — build-ledger BH_op21_ctk / ENUM_op20p (KEY3, CN). */
export const BODY_81004 = {
  error: {
    code: "ModelArts.81004",
    message: "Invalid request because you do not have access to it.",
    param: null,
    type: "Forbidden",
  },
  error_code: "ModelArts.81004",
  error_msg: "Invalid request because you do not have access to it.",
};

/** 404 invalid-model bodies — probe D_cn_oai (CN short dialect) and D_hk_oai (HK long). */
export const BODY_81009_CN = {
  error: { code: "ModelArts.81009", message: "Invalid model.", param: null, type: "NotFound" },
  error_code: "ModelArts.81009",
  error_msg: "Invalid model.",
};
export const BODY_81009_HK = {
  error: {
    code: "ModelArts.81009",
    message:
      "The model specified by the model parameter in the request does not exist. See the MaaS API Reference and specify a valid model name.",
    param: null,
    type: "NotFound",
  },
  error_code: "ModelArts.81009",
  error_msg:
    "The model specified by the model parameter in the request does not exist. See the MaaS API Reference and specify a valid model name.",
};

/** 400 range rejection naming the output cap — probe C_hk_openai (HK) / M_cn_5 (CN ds-flash). */
export const BODY_81001_CAP = {
  error: {
    code: "ModelArts.81001",
    message:
      "InvalidParamException: request param validation error, Invalid max_tokens value: 99999999, max_tokens must be between 0 and 131072.",
    param: null,
    type: "BadRequest",
  },
  error_code: "ModelArts.81001",
  error_msg:
    "InvalidParamException: request param validation error, Invalid max_tokens value: 99999999, max_tokens must be between 0 and 131072.",
};

/** 400 enum rejection for glm-5.3 reasoning_effort — build-ledger BC_cn_glm53_none. */
export const BODY_81001_ENUM_GLM53 = {
  error: {
    code: "ModelArts.81001",
    message:
      "request param validation error, Value error, reasoning_effort must be [low, high, max] for glm-5.3",
    param: null,
    type: "BadRequest",
  },
  error_code: "ModelArts.81001",
  error_msg:
    "request param validation error, Value error, reasoning_effort must be [low, high, max] for glm-5.3",
};

/** Route-miss body — probes R1-R12 / F_resp_cn (APIG.0101). */
export const BODY_APIG_0101 = {
  error_msg: "The API does not exist or has not been published in the environment",
  error_code: "APIG.0101",
  request_id: "132ef7ebcfdb5cad729b5bc91e5ba41c",
};

/** How pi-ai's SDK composes an error message from a recorded body (measured shape). */
export function flattenLikeSdk(status: number, body: unknown): string {
  return `${status}: ${JSON.stringify(body)}`;
}

/**
 * The edge's own 5xx page, byte-copied from a real session (2026-11-28,
 * session `01a221a2-80cc-7`, nine turns, identical text): what pi's
 * `errorMessage` carried after CloudWAF answered a chat request with an HTML
 * `502 Bad Gateway` page. This is the COMPOSED string pi stored (status + space
 * + body, the SDK folded the body into the message), not a body we re-encode —
 * a fixture typed by hand is how a false claim ships (see the header).
 */
export const ERROR_502_CLOUDWAF_RECORDED =
  "502 <html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body>\r\n" +
  "<center><h1>502 Bad Gateway</h1></center>\r\n<hr><center>CloudWAF</center>\r\n</body>\r\n</html>\r\n";
