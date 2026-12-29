FROM public.ecr.aws/lambda/microvms:al2023-minimal

RUN dnf install -y git tar gzip unzip && dnf clean all
RUN set -eu; \
    case "$(uname -m)" in \
      aarch64) bun=aarch64; mise=arm64; gh=arm64; \
        bun_sha=24f0230bcb70747cf48920197a22ba4e057d67636381a3a764b6a77f7062f159; \
        mise_sha=ccb47c46a9e728ab2fb7943219d8ea42ab290084febd5fe090253d1a6484aba7; \
        gh_sha=46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02 ;; \
      x86_64) bun=x64; mise=x64; gh=amd64; \
        bun_sha=a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e; \
        mise_sha=84f22ab67d913ff12e98d6275c0a5aa4d11bcfa6cd2e55deda364982575c336a; \
        gh_sha=09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e ;; \
      *) exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v1.5.0/bun-linux-$bun.zip" -o /tmp/bun.zip; \
    echo "$bun_sha  /tmp/bun.zip" | sha256sum -c -; \
    unzip -j /tmp/bun.zip "bun-linux-$bun/bun" -d /usr/local/bin; \
    rm /tmp/bun.zip; \
    curl -fsSL "https://github.com/jdx/mise/releases/download/v2026.12.14/mise-v2026.12.14-linux-$mise" -o /usr/local/bin/mise; \
    echo "$mise_sha  /usr/local/bin/mise" | sha256sum -c -; \
    chmod 755 /usr/local/bin/mise; \
    curl -fsSL "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_$gh.tar.gz" -o /tmp/gh.tar.gz; \
    echo "$gh_sha  /tmp/gh.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/gh.tar.gz -C /usr/local/bin --strip-components=2 --no-same-owner "gh_2.108.0_linux_$gh/bin/gh"; \
    rm /tmp/gh.tar.gz

COPY checkout-server.js machine-worker.js photon_rs_bg.wasm /opt/ready-for-agent/
ENV HOME=/root
WORKDIR /root
# The missing-invitation error comes from packages/opencode/src/lib/machine-worker.ts.
RUN set -eu; git --version; mise --version; bun --version; gh --version; \
    if output=$(bun /opt/ready-for-agent/machine-worker.js </dev/null 2>&1); then exit 1; fi; \
    echo "$output" | grep -F "error: Unpaired worker home."; \
    for file in .machine-key .machine-link repo .git .git-credentials .aws; do test ! -e "$file"; done

RUN install -d -m 700 /root/checkout
WORKDIR /root/checkout
CMD ["bun", "/opt/ready-for-agent/checkout-server.js"]
