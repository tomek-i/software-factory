# Question 8: a project layer for .NET/Aspire on top of the base.
FROM factory-base
USER root
RUN apt-get update && apt-get install -y --no-install-recommends curl libicu72 \
  && curl -fsSL https://dot.net/v1/dotnet-install.sh | bash -s -- --channel 10.0 --install-dir /usr/share/dotnet \
  && ln -s /usr/share/dotnet/dotnet /usr/local/bin/dotnet && rm -rf /var/lib/apt/lists/*
USER node
ENV DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1
RUN dotnet --info
