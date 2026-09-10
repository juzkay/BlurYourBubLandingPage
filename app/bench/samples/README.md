# Validation photos (not committed)

Drop real photographs here to validate and tune face detection. Real ones matter: every image
in this repo is a cartoon or a 3D render, and YuNet is trained on photographs — it is entitled to
score a rendered baby low, so those assets cannot tell a broken decoder apart from a working one
being asked the wrong question.

Most useful, roughly in order:

1. A crowd / venue shot (the band photo) — many small faces, hard lighting.
2. A group or class photo — the school case, faces in rows at similar small sizes.
3. A normal family photo with one or two close-up faces — guards against regressions.
4. Anything straight off an iPhone, unedited (HEIC, portrait orientation).

These are ignored by git — see .gitignore in this folder.
