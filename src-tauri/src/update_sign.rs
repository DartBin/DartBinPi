//! DartBin Pi 更新清单的 ed25519 验签（fail-closed）。
//!
//! 规范文本与 `scripts/sign-update.mjs` 的 `buildPayload` 逐字节一致：
//! 客户端内置公钥 `UPDATE_MANIFEST_PUBKEY`，私钥仅保存在发版机的
//! `update-signing.key.json`（已 gitignore，不入库）。

use base64::Engine as _;
use ed25519_dalek::{Signature, Verifier, VerifyingKey};

/// 规范文本版本前缀（与 scripts/sign-update.mjs 的 HEADER 同步）。
pub const PAYLOAD_HEADER: &str = "dartbin-pi-update-manifest-v1";

/// 内置公钥（SPKI DER → base64）。公开无害；对应私钥只在本地发版机。
pub const UPDATE_MANIFEST_PUBKEY: &str =
    "MCowBQYDK2VwAyEAJErjIKUMY7Ko4NLW5GKp3Sk0ZqX7yhVySvB7Z7HJpQ4=";

/// Ed25519 SubjectPublicKeyInfo 的 DER 固定前缀（12 字节）+ 32 字节裸公钥。
const SPKI_PREFIX: [u8; 12] = [
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];

fn embedded_verifying_key() -> Result<VerifyingKey, String> {
    let der = base64::engine::general_purpose::STANDARD
        .decode(UPDATE_MANIFEST_PUBKEY.trim())
        .map_err(|e| format!("内置公钥损坏: {e}"))?;

    if der.len() != SPKI_PREFIX.len() + 32 || der[..SPKI_PREFIX.len()] != SPKI_PREFIX {
        return Err("内置公钥 SPKI 结构错误".into());
    }
    let pk_arr: [u8; 32] = der[SPKI_PREFIX.len()..]
        .try_into()
        .map_err(|_| "内置公钥长度错误".to_string())?;
    VerifyingKey::from_bytes(&pk_arr).map_err(|e| format!("内置公钥无效: {e}"))
}

pub struct PackageLine {
    pub platform: String,
    pub kind: String,
    pub size: u64,
    pub sha256: String,
    pub url: String,
}

pub struct ManifestMeta {
    pub page: String,
    pub mandatory: bool,
    pub min_supported_version: String,
}

/// 生成确定性签名负载：`头\n版本\nmeta\tpage\tmandatory\tmin\n平台\tkind\tsize\tsha256\turl…`
pub fn canonical_payload(version: &str, meta: &ManifestMeta, mut lines: Vec<PackageLine>) -> String {
    lines.sort_by(|a, b| {
        a.platform
            .cmp(&b.platform)
            .then_with(|| a.kind.cmp(&b.kind))
    });

    let mut out = String::with_capacity(320 + lines.len() * 160);
    out.push_str(PAYLOAD_HEADER);
    out.push('\n');
    out.push_str(
        version
            .trim()
            .trim_start_matches(|c: char| c == 'v' || c == 'V'),
    );
    out.push('\n');
    out.push_str("meta\t");
    out.push_str(meta.page.trim());
    out.push('\t');
    out.push_str(if meta.mandatory { "true" } else { "false" });
    out.push('\t');
    out.push_str(meta.min_supported_version.trim());
    out.push('\n');
    for l in lines {
        let sha = l.sha256.trim().to_ascii_lowercase();
        out.push_str(&l.platform);
        out.push('\t');
        out.push_str(&l.kind);
        out.push('\t');
        out.push_str(&l.size.to_string());
        out.push('\t');
        out.push_str(&sha);
        out.push('\t');
        out.push_str(l.url.trim());
        out.push('\n');
    }
    out
}

/// 校验清单签名（fail-closed：任何异常一律拒绝）。
pub fn verify_manifest_signature(payload: &str, signature_b64: &str) -> Result<(), String> {
    let sig_b64 = signature_b64.trim();
    if sig_b64.is_empty() {
        return Err("更新清单缺少签名".into());
    }

    let verifying_key = embedded_verifying_key()?;
    let sig_bytes = base64::engine::general_purpose::STANDARD
        .decode(sig_b64)
        .map_err(|_| "更新清单签名格式错误".to_string())?;
    let sig = Signature::from_slice(&sig_bytes).map_err(|_| "更新清单签名长度错误".to_string())?;

    verifying_key
        .verify(payload.as_bytes(), &sig)
        .map_err(|_| "更新清单验签失败（清单可能已被篡改）".to_string())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    pub(crate) fn local_signing_key() -> Option<SigningKey> {
        let key_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("update-signing.key.json");
        let raw = std::fs::read_to_string(&key_path).ok()?;
        let parsed: serde_json::Value =
            serde_json::from_str(&raw).expect("私钥文件应是合法 JSON");
        let pkcs8 = base64::engine::general_purpose::STANDARD
            .decode(parsed["privateKey"].as_str().expect("缺少 privateKey 字段"))
            .expect("privateKey 应是 base64");
        assert!(pkcs8.len() >= 36, "PKCS#8 结构异常");
        let tail = &pkcs8[pkcs8.len() - 36..];
        assert_eq!(&tail[..4], &[0x04, 0x22, 0x04, 0x20]);
        let seed: [u8; 32] = tail[4..].try_into().expect("种子应为 32 字节");
        Some(SigningKey::from_bytes(&seed))
    }

    fn sample_lines() -> Vec<PackageLine> {
        vec![
            PackageLine {
                platform: "windows-x86_64".into(),
                kind: "nsis".into(),
                size: 12_345_678,
                sha256: "AABBCC".into(),
                url: "https://dartbin.online/dartbin-pi/download/windows-x64-setup.exe".into(),
            },
            PackageLine {
                platform: "darwin-aarch64".into(),
                kind: "dmg".into(),
                size: 42,
                sha256: "ddeeff".into(),
                url: "https://dartbin.online/dartbin-pi/download/macos-arm64.dmg".into(),
            },
        ]
    }

    fn sample_meta() -> ManifestMeta {
        ManifestMeta {
            page: "https://dartbin.online/dartbin-pi/download/".into(),
            mandatory: false,
            min_supported_version: "0.1.0".into(),
        }
    }

    #[test]
    fn embedded_pubkey_is_valid() {
        assert!(embedded_verifying_key().is_ok());
    }

    #[test]
    fn payload_is_deterministic_regardless_of_input_order() {
        let a = sample_lines();
        let mut b = sample_lines();
        b.reverse();
        assert_eq!(
            canonical_payload("0.1.0", &sample_meta(), a),
            canonical_payload("v0.1.0", &sample_meta(), b),
        );
    }

    #[test]
    fn payload_covers_every_security_relevant_field() {
        let base = canonical_payload("0.1.0", &sample_meta(), sample_lines());
        let mut l1 = sample_lines();
        l1[0].url = "https://evil.example/x.exe".into();
        assert_ne!(base, canonical_payload("0.1.0", &sample_meta(), l1));

        let mut l2 = sample_lines();
        l2[0].sha256 = "000000".into();
        assert_ne!(base, canonical_payload("0.1.0", &sample_meta(), l2));

        let mut m2 = sample_meta();
        m2.mandatory = true;
        assert_ne!(base, canonical_payload("0.1.0", &m2, sample_lines()));

        let mut m3 = sample_meta();
        m3.page = "https://phish.example/".into();
        assert_ne!(base, canonical_payload("0.1.0", &m3, sample_lines()));
    }

    #[test]
    fn rejects_missing_or_invalid_signatures() {
        let payload = canonical_payload("0.1.0", &sample_meta(), sample_lines());
        assert!(verify_manifest_signature(&payload, "").is_err());
        assert!(verify_manifest_signature(&payload, "not-base64!!!").is_err());
        assert!(verify_manifest_signature(&payload, "AAAA").is_err());
    }

    #[test]
    fn local_private_key_roundtrip_matches_embedded_pubkey() {
        let Some(signing_key) = local_signing_key() else {
            return; // CI / clean clone without private key
        };
        let payload = canonical_payload("0.2.0", &sample_meta(), sample_lines());
        let sig = signing_key.sign(payload.as_bytes());
        let sig_b64 = base64::engine::general_purpose::STANDARD.encode(sig.to_bytes());
        assert!(verify_manifest_signature(&payload, &sig_b64).is_ok());

        let tampered = payload.replace("0.2.0", "0.2.1");
        assert!(verify_manifest_signature(&tampered, &sig_b64).is_err());
    }

    #[test]
    fn payload_matches_expected_canonical_format() {
        let got = canonical_payload("0.1.0", &sample_meta(), sample_lines());
        let expected = concat!(
            "dartbin-pi-update-manifest-v1\n",
            "0.1.0\n",
            "meta\thttps://dartbin.online/dartbin-pi/download/\tfalse\t0.1.0\n",
            "darwin-aarch64\tdmg\t42\tddeeff\thttps://dartbin.online/dartbin-pi/download/macos-arm64.dmg\n",
            "windows-x86_64\tnsis\t12345678\taabbcc\thttps://dartbin.online/dartbin-pi/download/windows-x64-setup.exe\n",
        );
        assert_eq!(got, expected);
    }
}
