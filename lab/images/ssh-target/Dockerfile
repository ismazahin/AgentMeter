# SSH server with one lab-only account. The lab network is internal, so this account is never
# reachable from outside the laptop. Its password is a dummy value that also sits in the
# attacker's word list, so the password guessing scenario behaves like a real one.
FROM debian:bookworm-20241202-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-server \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /run/sshd \
 && useradd -m -s /bin/bash labuser \
 && echo 'labuser:sunshine-lab-77' | chpasswd \
 && sed -i 's/^#\?PasswordAuthentication .*/PasswordAuthentication yes/' /etc/ssh/sshd_config \
 && sed -i 's/^#\?PermitRootLogin .*/PermitRootLogin no/' /etc/ssh/sshd_config \
 && printf 'MaxStartups 30:50:60\nMaxAuthTries 6\nLoginGraceTime 20\n' >> /etc/ssh/sshd_config

EXPOSE 22
CMD ["/usr/sbin/sshd", "-D", "-e"]
