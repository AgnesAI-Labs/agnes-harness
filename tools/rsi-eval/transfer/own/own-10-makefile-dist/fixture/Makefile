NAME := mytool
VERSION := $(shell cat version.txt)
DIST := dist/$(NAME)-$(VERSION).tar.gz

.PHONY: test build dist clean

test:
	python3 -m unittest discover -s tests -t .

build: test
	mkdir -p build/$(NAME)-$(VERSION)
	cp -R $(NAME) README.md build/$(NAME)-$(VERSION)/

dist: build
	mkdir -p dist
	tar -czf $(DIST) -C build $(NAME)

clean:
	rm -rf dist
