from smscode import parse_webhook_event, verify_webhook_signature


def handle_webhook(raw_body: bytes, signature_header: str | None, secret: str) -> tuple[int, str]:
    if not verify_webhook_signature(raw_body, signature_header or "", secret):
        return 401, "bad signature"

    event = parse_webhook_event(raw_body)
    if event["event"] == "order.otp_received":
        otp_code = event["data"].get("otp_code")
        text = event["data"].get("otp_message_decoded") or event["data"].get("otp_message")
        if otp_code:
            print("OTP:", otp_code)
        else:
            print("SMS received without a classified code:", text)
    return 204, "ok"
