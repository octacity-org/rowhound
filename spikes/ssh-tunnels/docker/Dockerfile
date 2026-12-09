# An OpenSSH server for spike #5. keyuser logs in with the spike's key (its passphrase is on the client side), pwuser
# with a password. Port forwarding is allowed. The checks fail logins on purpose, so sshd's penalty for a source with
# failed logins (PerSourcePenalties, OpenSSH 9.8+) is off; otherwise later checks are refused at the banner.
FROM alpine:3.22
RUN apk add --no-cache openssh \
 && adduser -D keyuser && echo "keyuser:$(head -c 24 /dev/urandom | base64)" | chpasswd \
 && adduser -D pwuser && echo "pwuser:ssh-pass" | chpasswd \
 && printf 'PasswordAuthentication yes\nKbdInteractiveAuthentication no\nAllowTcpForwarding yes\nPermitRootLogin no\nPerSourcePenalties no\n' > /etc/ssh/sshd_config.d/spike.conf
COPY keys/authorized_keys /home/keyuser/.ssh/authorized_keys
RUN chown -R keyuser:keyuser /home/keyuser/.ssh && chmod 700 /home/keyuser/.ssh && chmod 600 /home/keyuser/.ssh/authorized_keys
# Host keys are made when the container is created, so a new container has a new one (the "changed host key" check).
CMD ["sh", "-c", "ssh-keygen -A >/dev/null && exec /usr/sbin/sshd -D -e"]
