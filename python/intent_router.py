import json
import re
import sys


TOKEN_PATTERN = re.compile(r"[^\W_]+", re.UNICODE)
TASK_PATTERN = re.compile(
    r"\b(?:buat|buatkan|bikin|bikinkan|membuat|jadikan|menjadikan|buka|"
    r"rancang|susun|kerjakan|revisi|perbaiki)\s+"
    r"(?:task|tugas|ticket|tiket|thread|desain|design|poster|banner|layout|"
    r"materi|visual|kampanye|campaign)\b",
    re.IGNORECASE,
)
QC_ACTION_PATTERN = re.compile(
    r"\b(?:cek|check|review|audit|qc|periksa|tinjau|nilai)\b",
    re.IGNORECASE,
)
DESIGN_SUBJECT_PATTERN = re.compile(
    r"\b(?:desain|design|poster|banner|draft|gambar|karya|visual|logo|layout|"
    r"materi|kampanye|campaign|feed|story|carousel|cetak|print)\b",
    re.IGNORECASE,
)
QUESTION_PATTERN = re.compile(
    r"\b(?:apa(?:kah)?|berapa|bagaimana|gimana|kenapa|mengapa|kapan|"
    r"cara|definisi|arti|jelaskan|jelasin|ukuran)\b",
    re.IGNORECASE,
)
DIRECT_QC_PATTERN = re.compile(
    r"^\s*(?:(?:tolong|mohon|minta|bantu|coba|please)\s+)*"
    r"(?:cek|check|review|audit|qc|periksa|tinjau|nilai)\b",
    re.IGNORECASE,
)
POLITE_QC_PATTERN = re.compile(
    r"\b(?:tolong|mohon|minta|bantu|please)\b.{0,80}"
    r"\b(?:cek|check|review|audit|qc|periksa|tinjau|nilai)\b",
    re.IGNORECASE,
)
QUESTION_QC_REQUEST_PATTERN = re.compile(
    r"^\s*(?:apakah\s+)?(?:saya|kamu|anda)?\s*"
    r"(?:bisa|bisakah|dapat|mau|ingin)\s+"
    r"(?:cek|check|review|audit|qc|periksa|tinjau|nilai)\b",
    re.IGNORECASE,
)
STOP_WORDS = {
    "altair", "aku", "anda", "apa", "apakah", "bantu", "bisa", "buat",
    "buatkan", "bikin", "dan", "desain", "di", "gambar", "ini", "jadi",
    "jadikan", "kan", "ke", "mohon", "minta", "please", "qc", "review",
    "saya", "tolong", "tugas", "task", "tiket", "untuk", "yang", "cek",
    "check", "audit", "periksa", "tinjau", "nilai", "thread",
}


def title_words(payload, ticket_type):
    source_parts = [
        str(payload.get("text") or ""),
        str(payload.get("referenced_text") or ""),
    ]
    for item in payload.get("attachments") or []:
        if isinstance(item, dict):
            source_parts.append(str(item.get("name") or ""))

    words = []
    seen = set()
    for token in TOKEN_PATTERN.findall(" ".join(source_parts)):
        normalized = token.lower()
        if normalized in STOP_WORDS or normalized in seen:
            continue
        seen.add(normalized)
        words.append(token[:16].capitalize())
        if len(words) == 4:
            break

    defaults = ["Task", "Desain", "Baru"] if ticket_type == "TASK_BARU" else ["Desain", "QC", "Baru"]
    for word in defaults:
        if len(words) >= 3:
            break
        words.append(word)
    return " ".join(words[:4])


def classify(payload):
    text = str(payload.get("text") or "").strip()
    referenced_text = str(payload.get("referenced_text") or "")
    task_requested = bool(TASK_PATTERN.search(text))
    has_qc_action = bool(QC_ACTION_PATTERN.search(text))
    has_design_context = (
        bool(DESIGN_SUBJECT_PATTERN.search(text))
        or bool(DESIGN_SUBJECT_PATTERN.search(referenced_text))
        or bool(payload.get("attachments"))
    )
    has_question = bool(QUESTION_PATTERN.search(text))
    explicit_task_request = bool(
        re.search(r"\b(?:tolong|mohon|minta|bantu|bisa|bisakah|please|coba|"
                  r"butuh|perlu|ingin|mau)\b", text, re.I)
    )
    explicit_qc_request = bool(
        DIRECT_QC_PATTERN.search(text)
        or POLITE_QC_PATTERN.search(text)
        or QUESTION_QC_REQUEST_PATTERN.search(text)
    )

    task_context = bool(DESIGN_SUBJECT_PATTERN.search(text) or DESIGN_SUBJECT_PATTERN.search(referenced_text))
    if task_requested and (not has_question or explicit_task_request):
        ticket_type = "TASK_BARU"
    elif task_context and explicit_task_request and not has_qc_action:
        ticket_type = "TASK_BARU"
    elif has_qc_action and has_design_context and (not has_question or explicit_qc_request):
        ticket_type = "CEK_DESAIN"
    else:
        ticket_type = "OBROLAN"

    is_work_task = ticket_type != "OBROLAN"
    return {
        "is_work_task": is_work_task,
        "ticket_type": ticket_type,
        "thread_title": title_words(payload, ticket_type) if is_work_task else "",
        "response": "",
    }


def main():
    payload = json.load(sys.stdin)
    print(json.dumps(classify(payload), ensure_ascii=False))


if __name__ == "__main__":
    main()
