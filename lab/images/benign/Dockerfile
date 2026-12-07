# Normal traffic: scripted browsing of the shop and occasional SSH logins, at human pacing.
FROM python:3.12.8-slim-bookworm

RUN pip install --no-cache-dir paramiko==3.5.0
COPY benign/benign.py shared/labnet.py /lab/
CMD ["sleep", "infinity"]
