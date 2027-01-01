FROM eclipse-temurin:21-jre AS java

FROM python:3.13-slim
# Fonts for Java's text measuring
RUN apt-get update && apt-get install -y --no-install-recommends fontconfig fonts-dejavu-core && rm -rf /var/lib/apt/lists/*
COPY --from=java /opt/java/openjdk /opt/java/openjdk
ENV PATH=/opt/java/openjdk/bin:$PATH PYTHONUNBUFFERED=1
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
# OpenDataLoader Accessure (Apache 2.0) adds tags. The checksum makes sure the file is the one that was tested.
RUN python -c "import urllib.request as r; r.urlretrieve('https://github.com/opendataloader-project/opendataloader-pdf-accessure/releases/download/v1.0.3/opendataloader-pdf-accessure-1.0.3-shaded.jar', '/opt/accessure.jar')" \
 && echo "ccab446aef1dbce89fa4aeedc8efba52e7fe5232f85331b3ec52c46afef8cbbf  /opt/accessure.jar" | sha256sum -c
COPY repair.py review.py colours.py phrases.py places.py language.py server.py ./
USER nobody
HEALTHCHECK --interval=10s --timeout=5s --start-period=10s CMD python -c "import urllib.request as r; r.urlopen('http://127.0.0.1:8000/health', timeout=4)" || exit 1
CMD ["python", "server.py"]
