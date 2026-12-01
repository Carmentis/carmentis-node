import {Encoder} from "cbor-x";
import { Utils } from "@cmts-dev/carmentis-sdk-core";

// microblock AF07D0AA39A791E58926F4EA6076B8FBE78321FA86ECBF167323698E56E1BE5D
const mb0 = "uQACZmhlYWRlcrkACWttYWdpY1N0cmluZ2RDTVRTbm1pY3JvYmxvY2tUeXBlA2ZoZWlnaHQBbHByZXZpb3VzSGFzaFggAwAAAAAAAAAUUNVMsDGlPtDfti4bwwpvvcuNPqBZmBZpdGltZXN0YW1wGmqz0NpjZ2FzGQEKaGdhc1ByaWNlGGRoYm9keUhhc2hYIAS5WMcOu6GqtOlxDaxMvWfj8of/6RxJOMc5Cm1+/eRvcGZlZXNQYXllckFjY291bnRYINBMlcVotNi+/dsT5ZUrZGxESoOLhYduNV9yQoUyrkEBZGJvZHm5AAFoc2VjdGlvbnODuQACZHR5cGUYNGlhY2NvdW50SWRYINBMlcVotNi+/dsT5ZUrZGxESoOLhYduNV9yQoUyrkEBuQAFZHR5cGUYMmRuYW1lcm5vZGUtb3BlcmF0b3Itc2ViYWRjaXR5ZE5pY2VrY291bnRyeUNvZGViRlJnd2Vic2l0ZWC5AANkdHlwZRh/aXNpZ25hdHVyZVhAQY9S0UIDZMc+WaZI2QZexU9BcHRCuEPSgNWM+M7aCV0B840dp3jIb4f7da2aX92Cs9BVYmzCtmMKgviNjMxTR2hzY2hlbWVJZAA=";
// microblock 1C83778089F64A0BE8D735DC21A6040D05C8F114C6C2970BB16E2D65263C5E1E
const mb1 = "uQACZmhlYWRlcrkACWttYWdpY1N0cmluZ2RDTVRTbm1pY3JvYmxvY2tUeXBlAWZoZWlnaHQaAAFYZWxwcmV2aW91c0hhc2jYQFggSngmkd2KpKROFZQatgKjTfOuJeDgugpr1/ufssE+JZZpdGltZXN0YW1wGmsEdF5jZ2FzGQE2aGdhc1ByaWNlGGRoYm9keUhhc2jYQFggvnIdsc5MGQzv1465LK/irK76uLuJIlaqPir4A0jJjGFwZmVlc1BheWVyQWNjb3VudNhAWCBHyIRSfx/6wsvxtc7/YsDyeNhKVC3RbnXI/oZEL/qOW2Rib2R5uQABaHNlY3Rpb25zgrkABWR0eXBlFGdhY2NvdW502EBYILOp29jfqkpbryMFo3Tl9NQTDA0bK/cyUxqeMP2KnhMeZmFtb3VudBoAF9SOb3B1YmxpY1JlZmVyZW5jZXh1Q2FybWVudGlzIGluY2VudGl2ZSBwcm9ncmFtOiByZXdhcmQgcGF5bWVudCBmb3Igbm9kZSBCRDRDMkE2NEE2QzBCNTI5OEI5NjkxQTkyQUM1NUYyRDZBQzlDQUM4NEU0Q0VEQTgyQjg0NzQyRTQyNDU1OUQwcHByaXZhdGVSZWZlcmVuY2VguQADZHR5cGUYf2lzaWduYXR1cmXYQFhAsXKveDEfOruKDh9BpVa+JRQSe+cFhzv3uxzaEHQyP60R2qFt/ZkbAgb8vwcsq43VuouArSyWjIv3gf6e+ST24GhzY2hlbWVJZAA=";
// microblock ABB4E6C465E0DAEAD812315009ADF9EFA69F2E5D6153773506F0952B058A2FC8
const mb2 = "2d//hBngAIJmaGVhZGVyZGJvZHnZ3/+LGeABiWttYWdpY1N0cmluZ25taWNyb2Jsb2NrVHlwZWZoZWlnaHRscHJldmlvdXNIYXNoaXRpbWVzdGFtcGNnYXNoZ2FzUHJpY2VoYm9keUhhc2hwZmVlc1BheWVyQWNjb3VudGRDTVRTAQNYIMkgK6ev/JvubEaSnUaF2e6vsqcp48rrjXXhclh1Gmj1GmsFkp8ZAicYZFggCUu8SlWffgt9ZN6t2d9iBL6TsAEbQqSLcLVIe6IAsMFYIBwOFU5fFGBLdL7vWb6qYCAbNdTHGcT2OJmj/oExRNay2d//gxngAoFoc2VjdGlvbnOC2d//hxngA4VkdHlwZWdhY2NvdW50ZmFtb3VudG9wdWJsaWNSZWZlcmVuY2VwcHJpdmF0ZVJlZmVyZW5jZRRYIOPJWyje/qXOP75FIw5qSHc2hkpOmhiibnslmMWa0pUSGgAHoSBgYNnf/4UZ4ASDZHR5cGVpc2lnbmF0dXJlaHNjaGVtZUlkGH9YQGzIl2y7owuuGrJ6cRcbXeojPEhvI0q65wi2gri7aInVLgi8K+RbsL7kz0q4nrMqDhP6KuqB3XiNRum0iD99AckE";

const basicEncoder = new Encoder;
const smartEncoder = new Encoder({
    tagUint8Array: false,
});

const obj = { buffer: Buffer.from("Hello"), uint8array: new Uint8Array(Buffer.from("Hello")) };
const basicEncoded = basicEncoder.encode(obj);
const smartEncoded = smartEncoder.encode(obj);
console.log(basicEncoded.length);
console.log(smartEncoded.length);

/*
const decoded0 = decode(mb0);
console.log(decoded0.get("header"));
const decoded1 = decode(mb1);
console.log(decoded1);
const reencoded0 = encoder.encode(decoded0);
const reencoded1 = encoder.encode(decoded1);
console.log(reencoded0.length);
console.log(reencoded1.length);
const redecoded0 = encoder.decode(reencoded0);
const redecoded1 = encoder.decode(reencoded1);
console.log(redecoded0);
console.log(redecoded1);

function decode(base64: string) {
    const buffer = Buffer.from(base64, "base64");
    console.log('buffer length', buffer.length);
    const uint8 = new Uint8Array(buffer);
    console.log('uint8 length', uint8.length);
    return encoder.decode(buffer);
}
*/